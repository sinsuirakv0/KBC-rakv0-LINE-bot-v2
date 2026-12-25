# LINEのtxt・Discord検索コマンド

2026-10-03。実装・オフライン検証と公開素材の生成実験を完了。実LINE送信・Northflank負荷は未確認。

## 入力と移植元

`!ping` 等は [txt catalog](../../../../../content/docs/CONTENT.md) で登録。`!help / !help ut` は同じcatalogの案内を返す。`ut / tut / st` はDiscord v2のcommit `02e6e9b` の仕様・公開資料・素材解決を参照する。LINE向けの表示・Session・配送を共通化し、Discord Client・Reaction・編集は持ち込まない。

| 入力 | 動作 |
| --- | --- |
| !ut / !tut / !st | KBC検索ページ（末尾jdbでJDB） |
| !ut 0 / !ut ネコ | 正式な形態名と別称を検索。ヒットした形態・別称を表示 |
| !ut 検索語 -f | 正規化なし・正式な形態名だけを検索。-forceはutのflagではない |
| !tut わんこ / !tut 0 | 現行Enemynameの名称と別称。ダミーは対応する別称を表示 |
| !tut 検索語 -f / -force | 表記そのままで名称・別称を検索。数値ID解決は有効 |
| !st N000-000 / !st 3000-000 | 分類・数値IDを完全解決。省略した0埋めも数値として解釈 |
| !st -f 検索語 | 先頭のflagでID解決・正規化をせず名前だけを検索 |
| !ut 0 origin [icon/wide/sprite] [f/c/s/u] | 形態画像。共有形態はUnitBuy列61/62から素材ID・m suffixを解決 |
| !ut 0 origin gacha [m/z] | ガチャ画像。省略時f |
| !tut 0 origin | 敵アイコン |
| !ut 0 file [f/c/s/u] / !tut 0 file | 存在確認済みの画像・imgcut・mamodel・maanimを番号で選択 |
| !ut 0 motion png f a 0 | 攻撃のFrame 0をPNG生成 |
| !ut 0 motion mp4 f w 0~~5 a 0~~5 | 歩行6＋攻撃6FrameをMP4生成 |
| !tut 0 motion gif a | 敵の攻撃全FrameをGIF生成 |
| !test-notify 5 | 別の入力なしで期限通知が配送される確認 |
| !bot name 名前 | BOT管理者限定で実行OCのBotの表示名を変更。[仕様・関数・更新API](../../oc/docs/BOT.md) |
| !test reply メッセージID [--chat 返信元トークMID] 本文 | BOT管理者限定。実行トークへ返信し、別OCの投稿も参照試験できる |
| !test sticker セットID スタンプID [--version 数字] [--option STKOPT] | BOT管理者限定。実行トークへの送信を1回試す。[実装と結果](../../oc/docs/TEST_STICKER.md) |

prefixは `!` を既定とし、`o.` も受け付ける。コマンド名はASCII大文字小文字を区別しない。`unit / enemy / stage` は別名。検索引数は16語・512byteまで。通常はDiscordと同じNFKC・小文字・かな・長音・波線の正規化。空白区切りの語は一つの名称内でAND照合する。形態名と別称を連結して語を跨がせない。utの通常検索は正式形態名を優先し、その後に別称を調べる。

数値IDはDiscordと同じASCII数字。stはrawキーまたは最長分類名を使うtypeキーへ変換し、完全一致で1件を返す。通常はKBCのmap/stageへ対応させる。末尾jdbの指定時は、IDで解決したマップにJDBのid=raw、名前検索にtype/map、ステージにstage付きリンクを使う。マップ名とsale別称の両方で検索し、旧マップの表示名は維持する。[snapshotの元資料・更新](../../../../../data/search/docs/SNAPSHOT.md)。

motionはpng/mp4/gif、f/c/s/u（utだけ）、a=攻撃・w=歩行・i=待機・k=ノックバック。PNGはFrame番号省略0、動画は範囲省略・開始~~終了・開始 終了。複数segmentを順番に描画し、--fullで全体表示。[描画の関数・上限](../../motion/docs/MOTION.md)。

## LINEの表示と対話

番号選択付き一覧の入力判定とページ案内は[共通Pagination](PAGINATION.md)を使う。ut/tut/stとOC送信先選択は10件表示、次・前・3pのリプライで移動する。表示文面の変更で操作語や数字の意味は変更しない。

通常1〜3件の詳細は1返信にまとめ、4件以上を10候補ずつ表示する。origin/file/motionの複数一致では先頭を勝手に選ばず本人の選択を待つ。最大512候補を保持し、総件数・現在ページ/全ページと絞り込み案内を出す。プレーンテキスト・空行・URLを使い、改行優先で1,500 UTF-16単位・1入力8 Actionまで分割する。

一覧への番号リプライは1〜10=選択、終了/取消/cancel=受付終了。ページ移動は一覧への「次」「前」、指定ページへはASCII数字と小文字p（例: 3p）をリプライする。9は9番の項目で、0は移動に使わない。ページ番号は1始まり。範囲外・0p・数値overflowは案内を返し、同じページへの移動は投稿を増やさない。同じ本人・トーク・最新の実送信prompt ID・期限内のSessionへ限定する。別人、別トーク、古いprompt、通常会話の数字は無視する。Sessionは128件、1本人×1トーク1件、送信完了から10分。SQLiteに候補の索引・検索条件・file選択段階を残す。

2026-10-04、利用者の実運用報告と指定でリアクションによるページ操作を廃止した。通知からページActionを作らず、getMessageReactionsを呼ばない。旧Protocolの型は保存済みEvent / Actionの復元用に残し、旧照会の完了はページへ反映しない。[旧案の調査と採否](../../../../../apps/line/docs/REACTIONS_AND_STICKERS.md)。

一覧とHelpの案内はプレーンテキストのリプライ操作に統一する。スタンプ・LINE絵文字の!id取得は維持する。SearchCatalog::session_revisionはsnapshotとPAGE_SIZEを組み合わせ、起動時に異なる表示件数の古いSessionを失効させる。これにより旧8件表示の番号を新10件表示へ再解釈しない。更新後は検索し直す。

変更先はsessions.pending_payloadへ保存し、新一覧の送信成功後だけpayloadとpromptを入れ替える。切替中の番号・ページ操作には待機案内を返し、別ページの項目を選ばない。確定失敗は旧一覧を復帰し、unknownは照合まで切替待ちを保持する。一覧の各候補表示は96 UTF-16単位までに縮め、10候補と操作案内を同じ1,500単位以内の投稿へ収める。

編集の代替は新しい返信成功後の旧候補の管理者削除（square.destroyMessage）。送信完了時に10分後の清掃を登録し、操作時は同じ削除Actionを前倒しする。削除失敗で新promptを巻き戻さない。任意清掃を追加できないほどOutboxが満杯なら清掃だけを省略する。管理者権限のないOCでは一覧が残る場合がある。

画像・動画・ファイルは [共通Media Worker](../../../docs/MEDIA.md) が準備する。通常返信の配送枠は生成完了を待たない。LINEでは受付・完成だけを投稿し、描画進捗によるAPI連打・疑似編集を作らない。ファイル候補は最大39件のHEAD確認後に表示する。選択中に別検索へ進んだ場合、以前の確認結果で新Sessionを上書きしない。

## 関数と関係

| 関数・型 | 働きと後続 |
| --- | --- |
| ContentCatalog::load | txtを検証し応答・helpを起動時登録 |
| ContentCatalog::command_help | 全体helpはindex.txtの本文だけを返す。個別helpは対象txtまたは応答txtを参照し、自動の一覧追加は行わない |
| commands::prepare | prefix・alias・help・入力上限を判定。SearchCatalogへ検索を依頼 |
| SearchCatalog::load/search | 利用時だけ最新snapshotの期限・内容を検証し、処理中だけ正規化・ID索引を構築。名称番号とrevisionをSessionへ保存 |
| SearchCatalog::detail/page | ヒット形態・ダミー別称・ID解決によるURLと、検索/ファイルページをLINE向け整形 |
| origin_path/file_options/motion_plan | 共有形態IDと素材path・描画条件を解決。通信は行わない |
| sessions::apply/selected | 本人・トーク・prompt・期限を照合。選択・ページ更新・MediaRequestを受付transactionで保存 |
| SearchCatalog::session_revision | データ内容・参照先と表示件数をSessionの版にする。操作時に旧一覧を失効 |
| Runtime::submit_batch | 検索をDB lockの外で計算し、重複排除・Session・軽量Action・MediaRequest・checkpointを同時commit |
| split_responses | LINEの文字数で分割。媒体のbyteをJSONへ入れない |

Bridgeの非同期受付は最大4受付・実処理1件。外部素材の取得や描画を受付・SQLite transaction内で待たない。基盤Smoke17条件、Command Smoke4経路、[実素材実験](../../../../../experiments/commands/docs/MEDIA_VERIFICATION.md)を確認した。コンテナ復元、実LINEでの番号返信・管理者削除・メディア表示は次の検証として残る。

## OC管理との接続

!ocの公開helpはContentCatalogを使う。管理入力・本人リプライ・審議・自動処理は [OC管理](../../oc/docs/OC.md) へ渡し、共通のsplit_responses・Outbox・prompt清掃を使う。OC照会は通常返信の配送枠を使わず、権限免除された投稿のCommandPlanは既存Runtime::apply_commandへ戻す。!コマンドの先頭語はURLとして誤検出しない。

通常応答・一覧・生成受付は入力へ自動replyせず普通に送信する。番号を入力する側は最新promptへのリプライを使う。!idのhelpは同じContentCatalog、取得・検索・同OCサブトークの返信情報は既存OC照会経路を使う。[ID仕様と関数](../../oc/docs/ID.md)。

利用者指定の実リプライ送信は!test replyへ追加した。本文は改行・空白を保って最大1,500 UTF-16単位、--chatには元メッセージがあるmから始まるトークMIDを指定する。投稿先は常に実行トーク。BOT adminだけが実行でき、既存Context照会・Outbox・SendMessageを共有する。通常の!replyコマンドや旧testの他機能は追加していない。[仕様・関数・試験範囲](../../oc/docs/TEST_REPLY.md)。

## 検証OCの操作

!test allowは検証OCのsMIDを複数登録・解除する。BOT adminだけに許可し、!test mention / delete / kick / deputy / adminは対象確認後、--apply付きで1回の実操作を登録する。mentionの--target-chatはpMIDの所属OCの照会先で、投稿先は実行トーク。管理操作の--target-chatは操作対象トーク、!test replyの--chatは返信元。txtの案内・共通Context・既存Outboxを使う。[仕様・関数・上限](../../oc/docs/TEST_OC.md)。

2026-10-04、利用者向け文面は[Messages](../../../docs/MESSAGES.md)のキーを使う。権限案内・状態ラベルなどの共通キーを優先し、新規キーはschema・用途別txt・呼出を同時に追加する。定型helpは引き続きtxt追加だけで登録できる。

2026-10-05、ut/tut/stの参照先をDiscordと同じ公開mainへ切り替えた。Adapterの独立更新処理が90秒周期で確認し、Coreは確認から120秒以上のデータを使わない。索引は検索・候補操作中だけ読み、Runtimeの常駐cacheを撤廃した。素材もassets/mainを使う。データ変更後は候補操作時に再検索を案内する。同じデータの確認時刻更新では候補を維持する。[資料・更新・期限](../../../../../data/search/docs/SNAPSHOT.md)。

!pushsetting android|ios [on|off|status]とandroid,iosの一括設定、statusで両OSの状態を扱う。引数なしは専用help、引数ありは既存OC照会・権限確認へ渡す。[にゃんこ更新通知](../../store_update/docs/STORE_UPDATE.md)。

2026-10-05、!skd / o.skdと日付指定を追加した。既存の有限準備workerへSchedule要求を渡し、親の通常投稿後にプレーンテキストをスレッド配送する。!pushsetting skdも既存OC権限・登録tableへ接続した。[履歴・遅延・保存・関数の仕様](../../skd/docs/SKD.md)。

!test mention-labelはBOT管理者専用で自由な表示名と最大9人のMIDを指定する。同一範囲への複数指定を既定、--separateは個別範囲の比較試験。ヘルプは!help test-mention。従来のtest mentionは維持する。[仕様・関数・Protocol v18](../../oc/docs/TEST_MENTION.md)。

2026-10-06、!botのadmin / setting / stop / start / statusを旧LINEから移植した。公開案内は!help bot、文面はmessages/bot.txt。権限更新はCoreの同じtransaction・SQLite snapshotを共有し、旧ファイルの再読込で解除を巻き戻さない。性能テスト・環境表示は後回し。[仕様・関数・検証](../../oc/docs/BOT.md)。

2026-10-07、Discord v2のgatya・sale・itemを追加。既存PrepareMediaでHTTPと最大32件の本文生成を行い、saleの9件以下の候補は共通Session tableでリプライ番号選択する。[仕様・関数・上限・検証](../../event_data/docs/COMMANDS.md)。

2026-10-08、旧LINEの予約・イベント通知を !push へ移植した。時間指定はCommandPlan::Pushから未来dueの既存Outboxへ保存し、名前での通知設定は共通EventData準備WorkerとSessionを使う。複数候補は10件表示・次/前/3p・番号選択で登録／解除する。[仕様・関数・保存・検証](../../push/docs/PUSH.md)。

2026-10-08、!idの名前検索は複数一致を番号選択できるようにした。既存OC照会で検索し、共通sessionsのid-v1へ渡す。操作時に素材snapshotを取得せず、本人・prompt・pending・送信成功後の確定を共有する。[関数・上限・確認範囲](../../oc/docs/ID.md)。

2026-10-08、idのメンバー検索とoc muteへtalkID:mMIDを追加。別トークの利用はBOT管理者専用。mute alltalkはOCの参加トーク全体の本人投稿を20件ずつ削除し、返信は実行元へ固定。[入力と共通処理](../../oc/docs/REMOTE_MUTE.md)。

2026-10-08、!bot statusはLINE照会を省いて通常配送へ登録する。oc mute alltalkは参加地点・取得終端で各トークの履歴削除を終了し、開始返信への本人の「停止」リプライを受け付ける。いずれもミュートは変更しない。[状態確認](../../oc/docs/BOT.md)・[履歴と制御Session](../../oc/docs/REMOTE_MUTE.md)。


niseclubは組込みコマンドとして予約し、help/niseclub.txtを必須にする。URLkeyの署名・設定と関数の関係はdocs/implementation/NISECLUB.md。


2026-10-17: ut/tut/stの標準リンクをKBCへ変更し、末尾jdbで従来リンクを選択する。関数・ID対応・選択時の保持はdocs/implementation/DATABASE_LINKS.md。

## 通常Talk（2026-12-20）

個人・グループ・旧ROOMでも共通の検索・help・番号リプライ・媒体・期限通知・skdを使用する。!id は me / talk / message / reply に対応し、!oc / !bot / !test はOC限定。!pushsetting は現在トークの通知設定のみを参加者が操作できる。skdの子投稿は通常リプライで配送する。[仕様](../../../../../apps/line/docs/TALK.md)。

`!gmttmes 秒 / del`（`o.gmttmes`も可）は現在のOCのBOT管理者専用。文面CSV・名前取得・定期送信は[探検ログ](../../oc/docs/GMTTMES.md)を参照。

`!xorshift シード 回数/範囲`は通常Talk・OC共通。`!xorshift mes シード 秒 / mes del`はOCのBOT管理者専用。[計算と定期送信](../../oc/docs/XORSHIFT.md)を参照。

`!abyssborder` は公開済みの共通ボーダーを表示する。OCのBOT管理者専用の `set / del` で毎時通知を設定する。[共通データ形式・状態と検証](../../../../../docs/implementation/ABYSS_BORDER.md)。
