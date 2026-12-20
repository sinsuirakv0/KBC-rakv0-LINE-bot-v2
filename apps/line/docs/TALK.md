# 通常Talk（個人・グループ）対応

2026-12-20。利用者指定により、参加済みのすべての個人・グループ・旧ROOMを既定で利用可能にする。参加招待の自動承認・新規参加は追加しない。

## 受信
- LINEJS 3.6.14の `Polling.listenTarget` 既定値は [3, 8]。既存の `/PUSH/1/subs?m=132` のHTTP/2接続でOC（service 3）と通常Talk（service 8）を購読する。OC初期購読と認証復旧が完了してからTalkのsign-onを同じ接続上で開始する。
- OCは従来どおりサーバーからpush hintを受けてfetchMyEventsを呼ぶ。TalkはSDKのsign-on sync応答フレーム（TMoreCompact/TCompact）自体に含まれるoperationsを受信する。応答が届かない限り待機し、Coreの受付・checkpoint保存が成功した後のみ次のsign-onを送る。通常TalkのHTTP /SYNC3・/SYNC4による周期取得は行わない。
- `TalkReceiver` は1要求・最大100 operationsの直列処理。即時空応答が連続する場合だけ250msの再購読抑制、Talk固有エラーは最大30秒backoff（共通rate limit待ちを除く）。認証エラーとCore保存障害は既存の復旧・停止経路に渡す。接続切断・終了時は待機をキャンセルし、未確定positionを進めない。
- SDKの内部TMoreCompactデコーダを再利用し、instance内でI64精度・破損フレームの長さと深さを保護。受信フレームは既存1MiB上限。OC補助取得の対象にu/c/r MIDは入れない。
- RECEIVE_MESSAGEのみ受け付け、u（個人）は送信者、c（通常グループ）とr（旧ROOM）は宛先をchatIdとする。Bot自身の送信は無視する。初回起動以前の履歴は実行しない。
- Letter Sealingのtext chunksは `e2ee.decryptE2EEMessage` で復号する。鍵不足で復号不能なメッセージは計測してスキップするため、自動再処理されない。通信・認証系の一時エラーは取得を再試行する。
- prefix ! / o. または通常リプライの本文だけをCoreへ送る。その他の会話・添付はCoreやOCログへ渡さない。
- `talk` checkpointに64bit revision（十進文字列）・global/individual revision・初回基準時刻・最大512件の暗号モードを保存。Core batch（最大100件か256KiB）と同じtransactionでcheckpointを進め、再取得はmessage IDで重複排除する。

## 送信・Core
- `deliverAction` はu/c/rをTalk、OCをSquareに振り分ける。通常テキスト・リプライは `talk.sendMessage`、Bot自身の候補一覧清掃は `talk.unsendMessage`。
- 暗号化メディアは `obs.uploadMediaByE2EE`、平文はTalk送信IDを指定して `obs.uploadObjTalk`。媒体を含む非冪等な送信で結果不明になった場合は既存Outboxのunknown管理を使う。暗号化を観測したトークは平文へ降格しない。
- Rust `talk::ingest` はOC管理・OC会話ログを迂回し、共通検索、媒体、番号リプライ、期限通知に接続する。!id は自分・トーク・メッセージ・リプライIDの参照に限定。!oc / !bot / !test（!test-notifyは別コマンド）はOC限定と案内。!pushsettingは現在のトークの設定のみを参加者が変更できる。OCのスレッド配送は通常リプライへ変換。
- 通常会話のアーカイブは作らないが、コマンド処理に必要な情報は共通Core DB・暗号化退避に残り得る。

## 設定・検証
| 環境変数 | 既定 | 内容 |
| --- | --- | --- |
| LINE_TALK_ENABLED | 1 | 0でTalkのみ停止 |
| LINE_API_CONCURRENCY | 2 | OCとTalkの通常RPCで共通（PUSH接続は別） |
| LINE_API_INTERVAL_MS | 250 | OCとTalkで共通 |

`npm run check`、`npx tsc`、`npm run smoke:talk` で宛先・復号経路・reply・cursor・重複処理・実SDK mock transport・無効化を確認する。Nativeをbuild後、`npm run smoke:talk-core` でCoreとOC共存・通常Talkのログ分離、個人への検索URL・期限通知、グループのID・通知設定を確認する。実LINE接続での検証は未実施。配備後に個人・グループ・OCで !ping / !ut / 番号リプライ / 画像を確認し、healthのtalkメトリクス（transport=push、service=8、frames、decryptFailures、errors、state）を監視する。

### オフライン検証結果

2026-12-20、初回のTypeScript build、Rust Native debug build（cargo build --locked -p kbc-node）、smoke:talk、smoke:talk-core、既存の smoke / smoke:recovery / smoke:oc / smoke:logs / smoke:skd / smoke:messages / smoke:persistence / smoke:commands が成功。検索データは当該mainのcatalogを使用。実LINEの受信・E2EE鍵の可用性、0.2CPU/512MiBでの長時間運用は別途確認する。

### PUSH経路の追加検証

実SDKのConnManager・Conn・Thriftを偽HTTP/2 transportで動かし、1接続・service 3/8購読、無通信5.5秒でTalkの追加sign-onとHTTP取得が0件、待機中のOC push hint、個人のTCompact応答、グループのTMoreCompact応答・64bit revision、Core受付完了後の再購読、切断→保存位置からの再接続・重複防止、Talk固有不正応答から同じ接続で回復を確認した。TypeScript build、smoke:talk / smoke:talk-core、および既存8種Smokeを再実行しすべて成功。
