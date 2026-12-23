# 通常Talk（個人・グループ）対応

2026-12-20。利用者指定により、参加済みのすべての個人・グループ・旧ROOMを既定で利用可能にする。参加招待の自動承認・新規参加は追加しない。

## 受信
- LINEJS 3.6.14の `Polling.listenTarget` 既定値は [3, 8]。既存の `/PUSH/1/subs?m=132` のHTTP/2接続でOC（service 3）と通常Talk（service 8）を購読する。OC初期購読と認証復旧が完了してからTalkのsign-onを同じ接続上で開始する。
- OCは従来どおりサーバーからpush hintを受けてfetchMyEventsを呼ぶ。TalkはSDKのsign-on sync応答フレーム（TMoreCompact/TCompact）自体に含まれるoperationsを受信する。応答が届かない限り待機し、Coreの受付・checkpoint保存が成功した後のみ次のsign-onを送る。通常TalkのHTTP /SYNC3・/SYNC4による周期取得は行わない。
- `TalkReceiver` は1要求・最大100 operationsの直列処理。即時空応答が連続する場合だけ250msの再購読抑制、Talk固有エラーは最大30秒backoff（共通rate limit待ちを除く）。認証エラーとCore保存障害は既存の復旧・停止経路に渡す。接続切断・終了時は待機をキャンセルし、未確定positionを進めない。
- SDKの内部TMoreCompactデコーダを再利用し、instance内でI64精度・破損フレームの長さと深さを保護。受信フレームは既存1MiB上限。OC補助取得の対象にu/c/r MIDは入れない。
- RECEIVE_MESSAGEのみ受け付け、u（個人）は送信者、c（通常グループ）とr（旧ROOM）は宛先をchatIdとする。Bot自身の送信は無視する。初回起動以前の履歴は実行しない。
- Letter Sealingのtext chunksは `TalkDecryptor` で正規化し、LINEJSの `e2ee.decryptE2EEMessage` で復号する。鍵の世代差・認証tagエラー時は下記の読み取り専用復旧を試す。それでも復号不能なメッセージは計測してスキップするため、自動再処理されない。通信・認証系の一時エラーは取得を再試行する。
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


### 2026-12-20: 本番Talk復号失敗への対応

本番main 3b1499f4 のログで service 8のPUSH応答5回・operation 3件・復号失敗3件・Core受付0件を確認。negotiateE2EEPublicKeyのRPCは成功している。従ってprefixではなく復号段階が原因。実際の鍵の不一致、欠損、暗号文破損のどれかは従来の集計だけでは断定できない。

- TMoreCompactの文字列判定時にUTF-8 BOMを失わず、binary chunkのbyte列を保持する。暗号化textのcontentType・versionをSDKへ正規化し、key IDの長さ等を検査する。
- SDK 3.1.4と3.6.14を比較。公開鍵cacheは旧版のkey IDのみから現行のMID + key IDへ変更されている。旧形式の衝突を再導入しない。SDKのnegotiateは最新版の鍵を返すため、復号失敗時だけ `getE2EEPublicKey(mid, keyVersion=1, keyId)` で受信envelopeが指定する世代を読み取る。通常受信・PUSH間隔は変更しない。
- 個人では自分のID別・MID別保存鍵を比較する。別IDで保存された秘密鍵は登録公開鍵に一致することを確認する。グループでは指定世代の保存済み共有鍵を利用する。spec 2のAES-GCM認証成功時だけcacheを修復する。修復は同じ鍵の組につき60秒に1回、最大128組。通信・認証系の一時エラーは制限を解除しcursor再試行へ渡す。新規鍵生成・登録・暗号化解除は復旧処理では行わない。
- `talk.decryptRecovered`、`talk.decryptFailureReasons`、`talk.lastDecryptError` と初回種別ごとの `kind=talk-decrypt-failure` を追加。カテゴリ例: authenticationTagMismatch、MissingTalkSelfKey、MissingTalkPeerKey、MissingTalkGroupKey。本文・MID・key ID・鍵・SDK生エラーは出力しない。秘密鍵が実際に消失している場合は元の鍵の正当な復元または再ログインが必要。再配備後の新規メッセージで確認する。
- 実LINEJSのX25519/AES-GCMで作った暗号化 !ping をTCompact個人・TMoreCompactグループのmock PUSHへ流す。BOMを含むbinary、旧世代公開鍵の再取得、誤cacheと旧自己鍵の修復、一時通信エラー再試行、改ざんされた暗号文の拒否、Core受付後の再購読を検証。実アカウントでの復号可否は未確認。



### 2026-12-20: MissingTalkSelfKeyからの復旧

本番902c3a1の再配備後に `MissingTalkSelfKey` を確認。SDKの受信鍵指定に対して保存されたID別とMID別の鍵が利用できていない。旧3.1.4のdecryptKeyChainは複数エントリでも先頭[0]の鍵を取り出してログイン応答のkey IDで保存する。3.6.14は各エントリのIDで保存・検証する。実際に失われた秘密鍵は公開鍵から復元できない。

- token login後・worker開始前に `recoverTalkKeys` を1回実行。現在のAuthStorageと旧Botの暗号化GitHubバックアップ（LINE_STORAGE_GITHUB_PATH）から自己鍵候補だけを読み、X25519で秘密鍵から公開鍵を導出する。サーバーから取得した自己登録公開鍵に一致した鍵だけを正しいIDへ修復。旧token・refresh・sequence・他アカウントの鍵はコピーしない。旧バックアップは変更しない。
- 最新鍵が確認できればMID別名も更新する。negotiate(self)が失敗した場合はSDK本来の登録順で検証済み鍵を選び、全世代を照合できない時は `registered-key-only` とする。保存は一括atomic・既存暗号化退避を使用。
- `kind=talk-key-recovery` の state、localCandidates、legacyCandidates、registered、verified、restored、currentAvailable で確認。MIDや鍵、tokenは出さない。秘密鍵がないときは自動再ログインしない。PUSHとOC受信は変更なし。
- 利用者が明示した場合のみ `LINE_E2EE_RELOGIN_REQUEST` と既存の `LINE_EMAIL` / `LINE_PASSWORD` / 6桁の `LINE_LOGIN_PIN` でLINEJSのpassword E2EE loginを1回試行する。実行IDは暗号化退避に記録し、同じIDの再起動では再試行しない。既存tokenのprofile確認後に一時MemoryStorageで新しい認証を行い、同一MID・サーバー登録鍵の確認後だけtoken・refresh・鍵をまとめて保存。旧sequenceは保持。PIN要求はcodeを出さず状態のみ。最大2分・常時worker開始前、失敗時は新tokenを保存しない。
- 既存セッションがサーバーから失効される可能性があるため再ログインは利用者が明示して実施。実LINE接続・PIN操作の確認は未実施。操作後は実行IDを空に戻す。必要な再試行は新しいIDを明示する。鍵がなければE2EE対応の正規ログインが必要であり暗号化を解除しない。

### 2026-12-23: 保存済みtokenが認証拒否された場合

`LINE_E2EE_RELOGIN_REQUEST` の明示IDがある場合だけ、起動時の認証拒否後に `reloginAccountIfRequested` を呼ぶ。Core DBの `metadata.owner` を読取専用で確認し、認証できなかった旧tokenや未照合の鍵を所有者の根拠にしない。所有者を確認できない場合は `owner-unavailable` となり再ログインを試さない。既存のTalk鍵修復後の一回限りの再ログインも従来どおり。新sessionのprofileが保存済みownerに一致しない場合は一切採用しない。所有者と新tokenを再確認できても新しい自己鍵を照合できなければ、認証障害からの復旧時に限り認証情報だけ採用し `adopted-auth-only` を出す。既存鍵を残し、OC復旧とTalk復号を分離する。鍵は検証済みのものだけ保存する。通常Talkを無効にしていても認証障害からの復旧は可能。API再開は最初のSquareページの永続保存後。
