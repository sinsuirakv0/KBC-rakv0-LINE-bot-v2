# 通常Talk（個人・グループ）対応

2026-12-20。利用者指定により、参加済みのすべての個人・グループ・旧ROOMを既定で利用可能にする。参加招待の自動承認・新規参加は追加しない。

## 受信
- LINEJS 3.6.14の `talk.sync`（SYNC4）、設定時は `request.request` + LINEStruct.sync_args（SYNC3）を使用。OC PUSH service 3 は従来どおり。
- `TalkReceiver` は5秒の待機、最大100 operationsの直列取得。既存ApiSchedulerを共有し、通信異常時の再試行は最大30秒backoff。終了時はAbortSignalで停止する。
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
| LINE_TALK_SYNC_PROTOCOL | 4 | 3で旧Botと同じ互換SYNC3 |
| LINE_API_CONCURRENCY | 2 | OCとTalkで共通 |
| LINE_API_INTERVAL_MS | 250 | OCとTalkで共通 |

`npm run check`、`npx tsc`、`npm run smoke:talk` で宛先・復号経路・reply・cursor・重複処理・実SDK mock transport・無効化を確認する。Nativeをbuild後、`npm run smoke:talk-core` でCoreとOC共存・通常Talkのログ分離、個人への検索URL・期限通知、グループのID・通知設定を確認する。実LINE接続での検証は未実施。配備後に個人・グループ・OCで !ping / !ut / 番号リプライ / 画像を確認し、healthのtalkメトリクス（decryptFailures、errors、state）を監視する。

### オフライン検証結果

2026-12-20、TypeScript build、Rust Native debug build（cargo build --locked -p kbc-node）、smoke:talk、smoke:talk-core、既存の smoke / smoke:recovery / smoke:oc / smoke:logs / smoke:skd / smoke:messages / smoke:persistence / smoke:commands が成功。検索データは当該mainのcatalogを使用。実LINEの受信・E2EE鍵の可用性、0.2CPU/512MiBでの長時間運用は別途確認する。
