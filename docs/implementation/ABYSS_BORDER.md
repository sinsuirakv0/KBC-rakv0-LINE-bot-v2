# グランドアビスボーダー通知（共通の読取専用データ源）

- `o.abyssborder [jp|en|kr|tw]` は指定地域の最新結果。地域省略時はJP。取得成功から10分未満は共通JSONのキャッシュを表示する。
- `o.abyssborder set [jp|en|kr|tw]` / `del [jp|en|kr|tw]` は現在チャンネル（LINE: OCトーク）の地域別定期送信登録 / 解除。BOT管理者のみ。地域を先に書く形式も対応。LINEは `!` prefixにも対応、通常Talkは表示のみ。
- 各地域で開催中・最新の観測がある場合、JST毎時単位に1回だけ送信。登録時や開催再開時は当該時刻枠の最新結果から開始する。同じ時刻枠を再起動時に重複送信しない。
- 開催期間外・未計測時は通知しない。登録先を保持したまま待機し、10分キャッシュ期限後に共通JSONを確認して開催再開時に自動復帰する。地域ごと独立し、通信失敗を期間外と誤認しない。
- Webの確認対象と同じ100、90、80、70、60、50、40、30、20、10、5、4、3、2、1%。残キャラは編成中10体を除く。
- 同一ランキングID内の比較用スナップショットが50〜70分前の場合は実際の経過分数を表示し、階層・キャラ数それぞれを比較（▲・▼・±0）。比較値がない場合は差分なし。
- Botは共有HTTPサービスを通じてGETだけを行う。公式ランキングへのスコア登録やアカウント作成は行わない。

## データ供給との境界

両Botに同じ環境変数 `KBC_ABYSS_BORDER_URL` を設定する（KBC PagesまたはVercel上の権限のある読み取り専用HTTPS JSON URL）。正規の取得元が発行する以下の形式のみ読む。取得元の実装・公開は別途必要。現在のWebの観測は画面内メモリのみで共有JSONを公開していないため、未設定の状態では通知・手動取得を実行できない。以下は仕様のフィクスチャであり現在値ではない。

```json
{
  "regions": {
    "jp": {
      "active": true,
      "snapshot": {
        "rankingId": 123,
        "current": {"observedAtMs": 1800000000000, "borders":[
          {"percentile":10,"floor":28,"remainingCharacters":13}
        ]},
        "previous": {"observedAtMs": 1799996400000, "borders":[
          {"percentile":10,"floor":26,"remainingCharacters":10}
        ]}
      }
    },
    "en": {"active": false, "snapshot": null},
    "kr": {"active": true, "snapshot": null},
    "tw": {"active": false, "snapshot": null}
  }
}
```

4地域のキーとactiveは必須。active=falseは期間外でsnapshot=null、active=trueかつsnapshot=nullは開催中・未計測。observedAtMsは実際の観測完了時刻（Unixミリ秒）、rankingIdはその地域の開催ID。公開元は地域ごと・毎時の正本スナップショットを1度だけ確定し、同じ時刻枠の内容を差し替えない。手動の更新確認は最新の共通JSONを読むだけで、スキャンの起動はしない。異なる開催の結果はpreviousへ含めない。不明値はnull、未確定の行は省略可。環境変数未設定時はユーザーに未設定と表示し、定期登録できない。

LINEでは `abyss_border.rs` がSQLiteに1件の4地域分のキャッシュと最大64件の地域別登録 / 手動リクエストを保持し、既存OutboxとMonitor Workerのライフサイクルを共用する。通信中にはSQLite lockを保持しない。

## 検証
4地域コマンド・差分計算・SQLite再起動後の重複防止・期間外からの再開をRust 1.98.0の3テストで確認。共通JSONの本番公開・実トークへの送信・公式ランキングへの通信は未実施。
