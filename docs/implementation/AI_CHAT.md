# AIチャット試験（LINEbotv2）

## 利用範囲

- OpenChatの `!ai 質問` / `o.ai 質問`。一般メンバーも外部無料AIを利用可能。Copilot SDKのみBOT管理者（rank >= 2）かつ本人認証済みを許可する。既存のContext照会・所属確認・完全一致の「健康おじ」判定を共有する。表示名は権限キーにも記憶キーにも使わない。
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

## マルチプロバイダー（Cloudflare先行運用）
- Cloudflare Workers AI: GLM-4.7-Flash → Gemma 4 26B。Groq: Qwen3.8-27B → GPT-OSS 20B。Cloudflare単独運用時は通常会話GLM、KBC・複雑な質問Gemmaを優先し、複雑な管理者質問は本人のCopilotを優先する。失敗・枠不足時のみ別モデルへ。Groqは未設定・実API未検証で保留。後日、無料契約と実APIを確認してから有効化する。
- OCのコンテキスト取得・所属確認で検証したrank >= 2という情報をRustから内部ポートへ渡す。既存MID認証設定とのAND条件でCopilotを利用可能。一般メンバーは明示指定・失敗時のfallback・プロンプトによる指示でもSDKを起動しない。管理者の `!ai copilot 質問` は本人認証が必要。
- `KBC_AI_EXTERNAL_FREE_ONLY=1` は有効にする外部プロバイダーの実際のアカウントが無料プランであることをオペレーターが確認してから設定する。キーはNorthflankの専用Secret。Cloudflareは `KBC_AI_CF_ACCOUNT_ID` と `KBC_AI_CF_TOKEN`、Groqは `KBC_AI_GROQ_KEY`。未設定は無効。SDKの既存無料枠安全確認は維持。外部APIはネイティブfetchのみ、固定された公式URLとモデルID以外には送信しない。Cloudflareの日次8500 Neurons概算、Groqは対象モデルあたり日次85リクエスト・17万トークンで抑制。公式のアカウント全体利用量ではなくBot起動中の独自安全枠であり、再起動・他サービスの利用量に注意。一般メンバーは同一MIDごと25問答/日、8秒間隔。その他の有料モデルへのfallbackなし。
- 共通のKBC・会話記憶処理と表示名を利用する。外部APIには自動取得した表示名、MID、メール、認証トークンの既知形式を送らない（会話本文に自ら記載した個人情報を完全検出するものではない）。OC全体のメッセージは渡さない。利用前にヘルプの外部送信注意を確認する。一般メンバーの応答なし・個別権限がない場合もCopilotへ切り替えない。
- 外部AIの起動時メモリ閾値70%、実行時85%。既存Copilotの55%/85%は変更なし。最大3回のモデル候補、外部APIの1回の推論内は最大3 HTTPリクエスト・最大4KBC検索。KBC取得中も中断可能。失敗時は以前の記憶を保持。モデルごとの実測トークン、呼び出し回数、メモリピークのみをログに記録。
- 試験 `npm run smoke:ai` と `Multi-provider AI verification`。実際のCloudflare/Groqは専用試験キーをActions Secretsに設定し、`live=true` を指定。公開済みKBC DBをその場でハッシュ検証し、架空の日本語メッセージ、記憶、実キャラID・形態・Lv・数値・Lv変更のテストを推論。LINE本番への送信や既存認証情報利用なし。

2026-12-31: CloudflareのWorkers Free（1日10,000 Neurons）を確認。専用のテストキーを使った [実測Actions](https://github.com/sinsuirakv0/KBC-rakv0-LINE-bot-v2/actions/runs/52822318461) でGLM/Gemma各5項目（日本語、記憶、KBC、レベル追従）成功、合計12 API呼び出し・13,773入力/2,557出力・約182 Neurons。Cloudflareのみを本番で有効にする。Groqキーは未設定のまま。

## 雑談と検索の分離
- 会話の意図判定はローカルの `ai/intent.mjs`。通常会話、ツッコミ、訂正、検索拒否にはKBCツールを渡さず、検索用の過去参照もプロンプトに添付しない。会話履歴は維持する。Cloudflare/Groq/Copilotに共通適用。
- 明示的なキャラ・敵・ステージのデータ要求、または直前に成功した検索に対する具体的な項目・レベルの追加質問だけで検索を許可。別の会話を挟んだ短いレベル変更は検索しないが、「さっきのキャラ」など明確な指定で以前の参照を再利用できる。判定が曖昧な場合は通常会話として対象の確認を優先。追加AI呼び出しなし。
- `ai_usage` に `intent` (`chat`/`kbc`) と `kbcSearches` を記録。質問本文・ID・認証情報はログに出さない。

## 2026-12-31: 回答本文なしと明示Lv検索
- Cloudflare GLM/Gemmaには `chat_template_kwargs.enable_thinking=false` を指定し、回答枠を通常1024・ツール利用1280トークンへ変更。1回のHTTPタイムアウトは最大20秒、日次の予約上限・全体の時間上限は維持。応答本文なし、タイムアウト、通信失敗、KBC検索未実施、認証、利用上限を区別。本文なしの場合は安全な終了理由と出力トークン数のみをログへ追加し、思考内容は表示・保存しない。
- 単一のキャラ名＋明示Lv＋基本性能の要求（挨拶、ひらがな、途中の句読点対応）、およびその直後の明確なLv変更は検証済みKBCを直接読み取り、正規の項目名で返す。外部モデル推論は0回、検索結果と会話履歴は保存。複数候補・未検出・通信失敗・無効レベルは明示する。公開DBの実測で通常にゃんま（ID44）と恋番長（ID648）の通称が重複することを確認したため、完全一致の通称「にゃんま」に限り、ID44の基礎形態名も検証して優先する。正式名称の一致や他の曖昧な通称は従来通り。メモリ制限、個人の使用回数制限、管理者限定Copilotは維持。複雑な相談や曖昧な質問は従来のAIルート。明示 `copilot` は従来通り本人認証されたSDK経由。
- `node ai/verify-local-kbc.mjs` はAI認証情報不要。公開済みDBの参照・ハッシュ検証を通して、報告された文面を再現し、実際の名前・Lv・能力値・外部推論0回を検証する。
- 未解決の候補が2〜8体で一覧が完全なときだけ、外部無料モデルに質問と候補の正式名・公開IDを渡し、128出力トークンまでの1推論で候補IDを選ばせる。全文のステータスや履歴、表示名は渡さず、候補外ID・JSON不正・判断不能・通信失敗は採用しない。取得済み候補から選べた場合もレベル・形態と能力値はKBC側で再検証する。明確な候補は引き続きAIなし。実際のAI判断には誤り得るため曖昧なときは候補一覧を返す。
