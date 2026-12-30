# AIチャット試験（LINEbotv2）

## 利用範囲

- OpenChatの `!ai 質問` / `o.ai 質問`。既存のBOT管理者（rank 2）による実行だけを許可する。既存のContext照会・所属確認・完全一致の「健康おじ」判定を共有する。表示名は権限キーにも記憶キーにも使わない。
- `!ai reset` は現在トーク×本人だけの記憶削除。`!ai status` は起動中のUTC日次利用量。推論しない。
- 既定は無効。通常TalkではOC管理者権限を確かめられないので対象外。
- Copilot Freeの個人認証は各利用者のアカウントで用意し、他人の個人枠の共有にはしない。NorthflankのSecretで `KBC_AI_ENABLED=1` と `KBC_AI_COPILOT_ACCOUNTS`（JSON: OC pMID → {login,token}）を設定する。秘密値の例は .env.example。Gitに実トークンを入れない。SDKの本人・Free SKU・残量・超過利用不可を確認できない場合は停止。
- npmの既存検証版 @github/copilot-sdk 1.0.34 を固定。旧パッケージは非推奨のため、後続で @microsoft/copilot-sdk への移行を別途検証する。

## 記憶と入出力

Rustの `ai_memory` はトークMID×送信者MIDを主キーとする。現在の表示名をLINEのContextから取得。直近25問答（50メッセージ）を候補として保持し、推論には新しい最大8問答・3,600 UTF-8 bytesだけを渡す。25問答到達または8,000 bytes超で古い部分を600文字以内の要約へ圧縮し、最大8件の短い補助記憶を保存する。質問と日本語の2文字単位で照合し、関連する最大2件だけを呼び出す。通常のOC全メッセージはAIに転送しない。AI回答は500文字、質問は600文字。記憶は最大16,000 bytes / 256トーク・本人の組合せ、最後の更新から30日経過で削除する。SQLiteの既存暗号化snapshotで退避される。AIの追加ログに会話・MIDや認証情報は残さない。既存OCログは既存仕様のまま。

`ai_usage` はSDKのモデル別 usage.inputTokens / outputTokens から実測値を集約する。推論と要約のCredits・トークンを分け、未報告はnull。実験上限は同起動（日次）1 Creditまたは50推論、毎回の公式Quota確認も行う。超過利用を認めない。再起動時は未完了AIを再実行しない。

## 関数と実行経路

1. `oc::ingest` → 通常のContext照会 → `oc::complete` の `bot_rank` → `ai::enqueue`
2. 共通Outbox PrepareMedia（AI同時待機1件、60秒待機制限）→ `ai::prepare` がSQLiteから本人の記憶を取得し、127.0.0.1のランダムポートの内部Bridgeへ要求。
3. `startAiBridge` → `createAiHandler` → `LabChat`。SDKは空のworkspaceと最小環境変数、組込みtool無効、推論ごとにKBC公開検証DBを固定オリジンからSHA-256照合して取得（常駐cacheなし）、LINE操作toolなし。
4. `statDisplay` でKBC表示名のまま整形。 `finish_media` のtransactionで記憶と通常送信Actionを確定する。既存の共通配送Workerから返信。
5. CoreとBridgeの起動失敗は区別し、Bridgeの失敗はAIだけを無効化する。cgroupの実質使用量（memory.currentから解放可能な非アクティブファイルキャッシュを除いた値）が55%を超える場合はAI起動を見送る。AI実行中は500ms間隔で監視し、実質使用量が85%を超えたらSDKの子プロセスだけを停止する。SDKを常駐起動しない。

## 検証

`npm run smoke:ai` は既存試験の再利用、KBC項目名、級別記憶・履歴容量・関連検索・トークン計測・未登録MIDの無推論を確認。Rustのscope/TTLとコマンド検証は `cargo test --locked -p kbc-core ai::tests`。
512MBコンテナ上の実RSS・Copilot本人認証・実OC返信・他のprepareMediaと競合する場合の応答遅延は未検証。mainへコードを反映しても既定では無効。実際の有効化は秘密設定・本人認証・稼働監視を行った後に選択する。AIの推論待ち中は共通準備Workerの他の重いタスクが遅れることがあるが、受信と通常の配送Workerは別。実測前に常時有効化しない。

2026-12-31: [検証Actions](https://github.com/sinsuirakv0/KBC-rakv0-LINE-bot-v2/actions/runs/52805563069) でAIの15テスト、RustのAIテスト、全体build、smoke / smoke:commands / smoke:ocが成功。KBCキャッシュを推論単位へ変更した後もAI15テスト成功。認証なしのSDK起動では別環境で追加RSS約53MiB（実推論時の値ではない）。

2026-12-31: Northflankの実コンテナでPATのGitHub `/user` はHTTP 200・本人一致だが、Copilot SDKのアカウントセッションとQuotaがTLS通信に失敗した。OSのCAパッケージが未導入と判明。Node.js標準の信頼済みルートCAを一時指定すると、本人・Free SKU・チャット残量99.9%・超過利用不可を確認できた（推論なし）。本番DockerにDebian `ca-certificates` を追加し、Copilotの子プロセスだけにCAバンドルを明示。CAの無効化はしない。`ai_failure` には秘密情報を含まない固定の失敗段階を追加した。

2026-12-31: 512MBのNorthflank実コンテナで memory.current=351.8MB、inactive_file=102.9MB、実質使用量約248.9MB、OOM/OOM kill=0を確認。総使用量での55%判定を実質使用量に変更し、実行中85%の監視とAI子プロセス停止を追加。`ai_memory_guard` と `ai_usage` / `ai_failure` にメモリ実測値を記録する。実推論の最大使用量はLINEでの動作試験で確認する。
