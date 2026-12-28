# OC管理コマンドと自動処理

2026-10-03。旧LINE Bot `c6796e0` の実装を参照。実装とオフライン検証まで完了。実LINEの削除・退会・通報API、PUSHの参加通知の網羅性、Northflank負荷は未確認。

## 入力と権限

`!help oc` は公開案内、`!oc adminhelp` は管理案内。設定はOC全体のsquareMid単位、入退室通知はトークのsquareChatMid単位。自動処理の初期値はすべてOFF。明示した旧管理設定は初回だけ変換して引き継ぐ。旧ログの変換はデータリポジトリの別Workflowで行う。

| 操作 | 旧版を維持した権限 |
| --- | --- |
| status / authority | OCの参加者 |
| kick | BOT mod以上。OC管理者という理由だけでは許可しない |
| mute | BOT mod以上、またはOC ADMIN。CO_ADMIN単独は不可 |
| url / media / watch / history | BOT mod以上、またはOC ADMIN / CO_ADMIN |
| setup / modroom / main / join / leave / adminhelp / 審議 | BOT admin、またはOC ADMIN / CO_ADMIN。BOT mod単独は不可 |

現在のOC所属と実行者の役割をSDKで照会してからRustが判断する。既定prefixは `!`、`o.` も受け付ける。Bot管理権限は `BOT_PERMISSIONS_PATH` で指定した機密ファイルの `version: 1`、`roles[].chatType/chatMid/userMid/role` からSQUAREのadmin/modだけを読み、squareMidと現在トークの旧aliasを照合する。ファイル未指定ならBOT権限なし。旧コードの初期管理者MIDは公開ソースへコピーしない。権限ファイルは起動時に読み、更新後は再起動する。旧ファイルのban・停止設定は今回取り込まない。

`!bot name` はこの所属照会・BOT権限・OC Outboxを共有するBOT管理者専用機能。OC管理人・副官の権限だけでは実行できない。[Bot名の更新と関数](BOT.md)。

| 新しい入力 | 動作 |
| --- | --- |
| !oc setup | 送信済みメニューに番号をリプライ。複数は `1 2`、解除は `off 1 2` |
| !oc modroom set / off / test | 現在トークを副官部屋へ指定、解除、送信確認 |
| !oc main / main set / main off | 本OCトークを選択、現在トークを指定、解除 |
| !oc join set [--mention] [--id] 本文 | 参加通知。`<name>`置換、複数行、メンション、旧版と同じ短縮ID |
| !oc leave set [--mention] [--id] 本文 | 退出通知。join / leave単独は現在設定、offで解除 |
| !oc url on / off / list [ページ] | HTTPS許可制削除、5件ずつのルール一覧 |
| !oc url add URL [exact / path / prefix / domain] | 許可範囲を追加。remove 番号 / allで削除 |
| !oc media on / off | 同じOC・送信者の30秒間の画像・動画について7件目以降を管理者削除 |
| !oc watch early / danger / cohort / report on / off | 即抜け、初参加危険語、一斉参加、危険語通報の個別切替 |
| !oc mute @対象 170 / 0:17 / 8/7-0:17 / inf | 数字は分、時刻・日付はJST、infは無期限。offで解除 |
| !oc mute list [ページ] | 20人ずつ表示 |
| !oc kick @対象 [--kickout] 理由 | 既定は直接BANNED、--kickoutでKICK_OUTのみ。--kick-out / --no-banも可。メンションまたはpで始まるMID、1回8人まで |
| !oc history / kick history | historyは直近15件、kick historyは処分だけ直近10件。名前・MID・実行者・理由・結果を表示。旧hisも可 |

joinmes / joinmsg / joinmessage、leavemes / leftmes / exitmes系、link / linkurl / adlink、mediadel / mediaburstはalias。kicktestは処分APIを呼ばず、kickの使い方案内だけを返す。`!oc url`へのURL直書きは行わず、addで範囲を明示する。期限は単一引数の `YYYY/M/D-H:MM` にも対応する。

setupは1 URL、2 media、3副官部屋、4 early、5 danger、6 cohort、7基本項目一括ON（通報を除く）、8自動処理OFF、9状態、10通報、11本OC選択。OFF指定の7も一括解除する。副官部屋からjoin / leaveを設定すると送信先を10件ずつ番号選択する。次・前・3pのリプライによるページ移動は[共通仕様](../../commands/docs/PAGINATION.md)を使う。取得できなかったトークでは、そのトークから直接設定できる。

対話は本人・トーク・送信済みの最新promptに結び付ける。通常の数字、別人、別トーク、古いpromptには反応しない。設定継続時は新prompt送信成功後に旧promptを管理者削除し、10分後の共通清掃も使う。終了・送信先確定時は設定を閉じ、promptの清掃を前倒しする。削除失敗で保存済み設定や新promptを巻き戻さない。

## 自動処理とPUSH

安価な候補判定に一致した投稿だけ、現在の送信者の所属・役割を照会する。URL・media・危険語・一斉参加はOC ADMIN / CO_ADMIN、BOT管理権限、Bot自身を免除し、役割が不明な場合は処分しない。明示muteは旧版どおり管理者免除より先に判定し、mute保存以後の投稿を削除する。

URLはNFKCで抽出し、同じorigin（scheme・host・port）のHTTPSだけを許可する。prefixはパス境界を含めて照合するため `/docs` は `/docs-evil` を許可しない。1投稿65種類以上のURLは許可判定上限を超えた投稿として削除候補にする。審議への通知は1投稿3URLまで。画像グループのGSEQ / GTOTALがある場合も最初の6件を残す。

参加・退出はSquare Eventのcreate/update member、create/join/leave/update chat memberをplain DTOへ正規化する。OC全体とトーク内の所属を分け、同状態・古い状態を重複通知しない。OC全体の通知先は明示した本OCトーク。参加時刻とmember作成時刻が2分以内で、今回の状態保存に過去参加がない場合だけ初参加とみなす。作成時刻は後続の同一参加通知と既存の退出確認APIでも補完する。長期ログと短期の処分判定状態は分け、作成時刻不明の参加者を初参加と推定しない。

- 初参加2分以内の「チート」「代行」はNFKCで検知し、投稿削除とKICK_OUT。reportがONの場合だけSCAM通報を先に要求する。失敗・不明の通報は自動再送しない。
- earlyは、OC全体LEFTまたは設定した本OCトークのLEFTを契機に現在のOC全体LEFTを照会する。記録した参加から5分以内（ちょうど5分を含む）は初参加・再参加・初参加未確認を区別せずBANNED。5分超〜30分は従来どおり初参加確認済みだけ審議し、再参加者・未確認は副官ログのみ。サブトーク退出をOC全体退会とみなさない。
- 初参加3人以上が2分以内に参加すると30分監視。危険語・URL・招待らしい投稿を副官部屋へ通知し、一斉参加だけで自動処分しない。

副官部屋のURL審議は1 exact / 2 path / 3 prefix / 4 domain / 5却下。処分審議は再参加禁止 / 無視 / 解除。解除は依頼を記録するだけで、BANNED解除APIは実装していない。審議権限と現在の対象所属を再確認する。自動処分・審議はBot・管理者・副官・BOT管理権限・未知roleを保護する。手動kickはBot・BOT管理権限・未知roleの保護を維持するが、既知のOC ADMIN / CO_ADMINはLINE側の権限判定に委ねる。

参加者一覧の常時巡回、旧polling heartbeat、thread/VOOMのノートURL削除は持ち込まない。投稿から独立したトークイベントの補助取得は [Adapter](../../../../../apps/line/docs/ADAPTER.md) で扱う。ノート削除は旧実装でも暫定的で権限免除を確認できないため後続調査とする。probe / identityは利用者指定で後回し。PUSHが必ず全参加・退出を通知する保証はなく、実OCでイベント種別と処分の見逃しを観測する。

## 関数と永続化

| 関数 | 働きと相互関係 |
| --- | --- |
| oc::ingest | 本文なしID参照を保存してから、mute、管理入力・Session・審議、候補判定の順に既存受付transactionで処理 |
| commands::parse / execute / session_reply / case_reply | 引数・旧権限・設定・本人返信を解決し、requestまたは通常返信を登録 |
| request / complete | OcRequestとJobを既存Outboxへ保存。結果登録と後続Action・設定を同一transactionで確定 |
| commands::target / mutation | 現在の対象MID・OC・役割・revisionを照合し、処分結果を履歴へ記録。複数対象は直列 |
| moderation::candidate / execute | 安価な候補と現在roleを分離。処分候補以外の通常Commandは既存apply_commandへ渡す |
| moderation::member_event / confirm_left | トーク状態・参加回数・初参加・一斉参加を保存し、退会照会後に処分を判断 |
| moderation::member_name / complete_notice / send_notice | OC単位の観測名を参照。不足する通知対象だけ既存Member照会を依頼し、再起動後も同じ通知本文を生成 |
| SquareDirectory.chat / execute | OC対応だけを有限cache、roleは現在照会。SDK返値を検査し、BigInt revisionを文字列DTOへ変換 |
| normalizeEvent / Receiver.accept | テキスト・媒体・参加退出を正規化し、Core commit後にcursorを確定。baselineより古い履歴ではOC追加取得を省く |
| Runtime::next_query_action | 既存actionsから読み取りだけをqueryingへ。Adapterの1照会loopで処理し、同じトークの通常配送枠を使わない |
| deliverAction / ApiScheduler | 2通常配送・1照会のloopが全APIの同じ2並列・250ms間隔・cooldownを共有。更新と通報も実fetch直前にsendingを保存 |

queryingは再起動時queuedへ戻し、読み取りは再実行できる。削除・membership更新・通報のsendingはunknownへ戻し、自動再実行しない。SDK通信後のエラーもunknown。通信前の期限切れはfailed。操作受付から権限照会まで60秒、処分Action作成から通信開始まで30秒の上限を置く。照会の継続は元イベント時刻を優先し、別の管理操作に追い越されにくくする。通常返信は独立して進む。

SQLiteのoc_settings / oc_notifications / oc_sessions / oc_members / oc_presence / oc_media / oc_notices / oc_cases / oc_historyが対応する状態を所有する。既存Core DBのバックアップ・復元単位に含める。毎分の暗号化snapshotとして既存GitHubストレージへ退避・復元する。設定2048OC・通知2048トーク、ルール100・mute100/OC、設定payload192KiB、Session128/10分、候補64、審議256/7日、参加・トーク状態各8192、連投4096/30秒、通知抑制1024、操作履歴2048。既存DBの64MiB・未解決Action2048上限も共有する。状態の上限で古い参加記録を落とした場合は過去参加の網羅を主張しない。

`npm run smoke:oc` は実LINEへ接続せず、旧権限区分・本人Session・照会中ping・再起動・unknown非再送、mute/URL/画像、PUSH正規化・通知・OC全体退会・危険語・一斉参加・URL審議を検証する。既存smokeとsmoke:commandsも実施する。実APIの成功を意味しない。[設計判断](../../../../../docs/decisions/OC_MANAGEMENT_V1.md)、[共通Runtime](../../../docs/RUNTIME.md)を参照。

`LEGACY_OC_SETTINGS_PATH` の旧管理設定は、Runtime::open → oc::import_legacyで初回だけ取り込む。settings・joinMessages・leaveMessagesを変換し、新版設定を上書きしない。期限切れmuteは取り込まず、未知のURLルール・過大な設定は黙って捨てず起動を止める。旧setupSessionは再利用しない。

## 2026-10-03の旧仕様照合

通常応答は入力へのreplyを付けない。入力側の番号リプライは継続する。原因投稿を残す一斉参加の副官通知だけは同じOCのサブトークをまたぐreplyに結び付ける。削除した原因投稿へreplyしない。通知本文はmention→短縮ID→本文の順。KICK_OUT / BANNEDは通常のLEFT通知へ変換せず、別種のログを残す。

手動kickは既定で直接BANNED（manual-ban）、--kickout（--kick-out / --no-banも可）でKICK_OUTのみ（manual-kick）。オプションは理由から除外し、結果に処分の種類・名前・MID・理由、副官ログに実行者・実行トークを含める。履歴にも両種類を記録・表示する。通信後の不明結果は成功と書かない。muteは期限・残り時間を表示し、警告はmention付き、60秒抑制、実送信ID確定後15秒で共通DeleteActionにより管理者削除する。左記の警告削除は独立したTimerを増やさない。oc_historyへ名前・実行者名・理由の列を追加し、旧DBは起動時に不足列だけ追加する。

leftmessageと処分審議の旧aliasを復元した。BANNED解除は引き続き依頼記録だけ。[旧コード・GPT調査との照合](../../../../../docs/research/OC_LEGACY_COMPATIBILITY_2026_10_03.md)、[!idの関数・範囲](ID.md)。smoke:ocでkicktest非処分、通常送信、同OCのサブトーク参照・名前検索、mute警告清掃、BANNED非退出通知、再参加者非処分を既存シナリオへ追加して検証する。

2026-10-04、BOT管理者限定の [!test reply](TEST_REPLY.md) を同じContext照会とOutboxへ接続した。text_actionのTextDeliveryは任意のrelated_message_idを受け取り、通常応答では省略、副官通知では原因投稿ID、送信テストでは指定したIDを使う。新しいProtocol・Queue・通信経路は追加しない。

## 管理下OCでのテスト

利用者向けの権限案内・設定表示・通知・履歴ラベルは[Messages](../../../docs/MESSAGES.md)を共有する。表示の変更は保存状態やコマンドの判定語へ適用しない。入退室のOC別本文は既存設定を維持し、共通のメンション・ID付加部分は文面カタログを使う。mention_spanは編集後の本文からUTF-16位置を求める。

通常の管理機能の権限区分・対象保護を維持し、!testの複数OC許可登録とメンション・管理操作を別に追加した。BOT adminだけが管理下の検証対象OCを登録し、実行元と対象の双方を照合する。実APIでの権限不足の結果も記録する。[検証OCの操作と関数](TEST_OC.md)。

## 参加・退出通知の名前補完（2026-10-04）

LINEJS 3.4.2のSquareEventNotifiedLeaveSquareChatはsquareMemberを持つ場合がある。Adapterがこの項目を読まず、Coreも同じトークのpresenceだけから名前を探していたため、<name>が「メンバー」になっていた。退出のsquareMember.displayNameを保持し、名前のない参加・退出は同じOCのlog_membersとoc_presenceの観測済み名を参照する。他のOCの名前は使わない。

名前・メンションが必要な通知対象で、観測名もない場合だけ、既存OutboxのMember照会を1件追加する。処分用の照会とAction IDを分け、通知のための取得を受信transactionで待たない。未知の名前をpresenceへ代替ラベルで保存しない。照会したMID・OCを検査し、失敗時は「未取得 (pMID)」で送る。成功した名前は状態や時刻を変えず不足名だけ補う。既存90秒の重複通知抑制・API枠・Queue上限を使う。

SDKの名前付き退出、サブトークの投稿で観測した名の再利用、未知参加者の1回照会・再起動、照会失敗時のMID付き案内をOC Smokeで確認した。build・型検査・Clippyと受信基盤のSmokeも通過した。名前のない参加・退出のSDK応答や、退会後に照会できる範囲は実OCでの確認事項として残る。

!pushsettingはstore_settingから既存Context照会へ接続する。OC ADMINまたはBOT admin/modだけがトークのストア通知を設定・確認できる。OC CO_ADMINだけでは許可しない。[登録と監視](../../store_update/docs/STORE_UPDATE.md)。

!pushsetting skdの登録・解除・状態照会も既存store_setting経路でOC管理者またはBOT管理者・モデレーターを確認する。設定先は実行トーク。通常の!skd表示は管理権限を要求せず、既存のmute・自動処理のCommandPlan経路を通す。[SKDの仕様](../../skd/docs/SKD.md)。

2026-10-06、共通BOT権限はSQLiteで最新状態を照合する。!bot settingの変更をOC管理・自動処分保護・name・Test・pushsettingへ即時反映する。停止中もログ保存を継続し、start以外の新規処理を止める。[入力・旧権限区分・停止と復元](BOT.md)。

## 2026-10-08：遠隔設定とOC全体の過去投稿削除

`talkID:mMID`によるメンバー検索とmute設定は、別トークならBOT管理者専用。遠隔ミュートは警告・modroom通知なし。`mute alltalk`はOC全体の参加トークで本人の取得可能な過去投稿を20件ずつ削除し、明確な拒否なら小分けする。結果は実行トークだけへ。[入力・権限・上限・関数・未確認事項](REMOTE_MUTE.md)。

## 同名の再参加時のミュート継承（2026-10-09）

利用者指定により、同じOC内で登録時の表示名が完全一致する新しいpMIDへ、有効なミュートを引き継ぐ。同名の別人も対象。空の名前・部分一致・大小文字やUnicodeの曖昧な一致・別OCは対象外。比較する表示名は既存Adapterの改行置換・80文字制限後の値。既存設定のnameをそのまま利用し、Protocol・DB schemaの変更はない。

moderation::inherit_muteはOCの有効な名前設定を探し、新MIDへMuteをコピーしてsave_settingsする。終了時刻・since・silentを保持し、再参加を理由に期間を延ばさない。有効な同名設定が複数あればsinceが最新の設定を使い、既に有効なMID設定は上書きしない。Bot自身・期限切れ・ミュート登録より古い参加や投稿は継承しない。期限切れ設定を除いても既存の100 MID/OC上限に達している場合は追加せず、既存の上限を維持する。

member_eventは名前付きJOINED、既存の同OCの観測名から継承する。古いイベントで状態を巻き戻さず、同じJOINED状態の再観測でも名前の継承は確認する。参加メッセージや危険語監視がOFFでも処理する。参加者名が不明かつOCに有効な名前付きmuteがある場合は、共通MemberNotice Phaseで一件のMember照会をOutboxへ保存する。参加通知も名前を必要とする場合は同じ照会へTemplateを付け、二重取得しない。

complete_noticeは返却されたMID・OCと成功・JOINED状態を確認して継承し、不足名を補完する。通知Templateがなければ利用者へのメッセージを送らず終了する。取得失敗や未取得の代替ラベルでは名前によるミュートを作らない。照会は既存Worker・API枠・再起動復元を使い、受信中にAPIを待たない。muteは新MIDの初回投稿でもsenderNameまたは同OCの観測名から継承して、その投稿を既存DeleteMessageへ渡す。名前が取得できるまでの投稿を遡って一括削除する処理は追加しない。

commands::targetのoff / del / remove / 解除は、対象MIDの保存された登録名（なければ照会した現在名）と完全一致する同OCの全設定を除く。改名後の新MIDを指定しても旧MIDをまとめて解除し、旧名設定からの再継承を止める。空名の場合は指定MIDだけ。別OC・別名は維持する。過去履歴削除のJobは再開しない。

最小検証は既存smoke:oc。名前一致で期限・silentを保存、改名後もMIDで投稿削除、部分一致と別OCを除外、通知未設定の名前補完と再起動、補完失敗後の初回投稿での継承、改名後の解除による旧MIDの一括解除、解除後・期限切れ後の非継承をSDK mockで確認する。実LINEでの参加者名取得範囲は未確認。

検証結果（2026-10-09）: Native build・TypeScript check・Clippy（release/all-targets/警告拒否）・fmt check・文面キー監査とsmoke:oc / smoke:messages / smokeが成功。実LINEへの接続・本番での再参加試験は行っていない。

## 初参加者の即抜け誤判定の修正（2026-10-15）

利用者から、新規参加者の退出で「再参加者の本OC短時間退室」と表示され、自動処分されないとの報告。修正前のNativeで、作成時刻なしの本トークJOINED→作成時刻付きのOC全体JOINEDを再生するとfirst=0が残ることを再現した。member_eventが同じJOINEDを早期returnし、後続情報で初参加を補完しなかった。またfirst=false / visits=1という未確認の状態も、再参加と同じ文面になっていた。実際の報告対象のイベント列は未取得で、この再現を本番の唯一の原因と断定しない。

- `first_join`は正の有限なmember作成時刻と保存済み参加時刻の差が2分以内かを共通判定する。
- `track_join`はJOINEDの状態保存と補完を担当する。最初の通知に時刻がなくても、同じ参加（state=JOINED、visits=1）の後続通知でfirstだけを補完する。参加時刻・参加回数・発言数は変えない。同じトークの重複、同じ参加の時刻が前後した通知、OC全体と本トークの別経路にも適用する。初参加が新たに確認された場合は既存cohort判定も共用するが、参加から2分経過した人の遅い補完で新しい監視を始めない。
- 退出後に届いた、退出時刻以前のJOINEDを新しい参加として数えない。OC全体と本トークの過去状態もlastと照合する。本当に退出より後のJOINEDは従来どおりvisitsを増やし、初参加へ戻さない。
- `confirm_left`は既存Member照会でLEFT・対象保護を確認した後、`OcMember.createdAtMs`（なければ退出イベントのmemberCreatedAtMs）でvisits=1の不足情報を補完する。Protocol v23でこの任意項目を追加。旧保存Jobはdefault=Noneで復元し、API照会数を増やさない。
- 5分以内のBANNED、5〜30分の審議、サブトークだけの退出除外、現在のOC全体LEFT確認、BOT権限・OC管理者等の保護は維持する。時刻不明・作成時刻が古い人を推測で処分しない。visits>1だけを「再参加者」と表示し、不足情報で初参加を確認できない場合は`moderation.confirm_left_unknown`で区別する。

既にvisitsが複数になった過去の記録を一括で初参加へ戻したり、以前の退出を遡って自動処分したりしない。状態は既存SQLiteとGitHub snapshotで復元し、新しいTable・常時取得・Queueは追加しない。

既存smoke:ocで、後続通知・同じトークの重複と逆順・再起動・退出後の別scope古いJOINED・既存Member APIでの時刻補完・時刻不足と古い作成時刻の非処分・本当の再参加者の非処分を確認する。前版での再現失敗は`first: 0 !== 1`。実LINEでの再参加/退出試験・本番配備は別途行う。

検証結果: Protocol生成、Native release build、TypeScript check/build、Core/ProtocolのClippy（release/all-targets/警告拒否）、Rust format、smoke:oc / smoke:messages / smoke、文面キー・BOM・資料リンク検査が成功。Member API補完ケースはmember照会1件でBANNEDとなり、新しい照会を発行しないことをSDK mockで確認した。

## 5分以内の退出条件の変更（2026-10-17）

利用者指定で、`confirm_left`の5分以内BANNEDからfirst / visits条件を外す。作成時刻が不明・古い場合も、記録したJOINEDから退出までが0〜300,000msなら同じ処分にする。初参加の情報は危険語・一斉参加・5分超の審議に引き続き使用する。参加時刻自体が記録されていない場合に、滞在時間を推測して処分する変更はしない。

現在のOC全体LEFT、監視ON、Bot・管理者・副官・BOT権限・未知roleの対象保護、過去の別scope通知による状態巻戻し防止を維持する。以前の退出を一括で再処分しない。表示・履歴の判断理由は「参加から5分以内」へ変更。smoke:ocは初参加未確認・古い作成時刻・再参加者の5分以内BANNEDと、300,000ms / 300,001msの境界・サブトーク退出の除外を検証する。

再参加を本トークJOINEDだけで観測すると、OC全体presenceには前回のLEFTが残る。この後のOC全体LEFTを単純な同一状態の重複として捨てていた。`member_event`は監視ON・OC全体または本トークのLEFTに限り、前回通知より新しく今回退出以前のJOINEDが`oc_members`にあれば、新しい退出として受理する。同じ退出の重複は従来どおり抑止する。既存smoke:ocで本トークだけの再参加→OC全体退出もBANNEDとなることを検証する。

検証結果: Native release build、Core/ProtocolのClippy（release/all-targets/警告拒否）、TypeScript check/build、Rust format、smoke:oc / smoke:messages / smoke、文面キー・BOM・資料リンク検査が成功。本トークだけの再参加ケースは修正前NativeでLEFTのまま、修正後はBANNEDとなった。実LINEでの退出・処分と本番配備は未実施。

## 2026-12-25 手動kickの権限判定とKICK_OUT指定

退会済みの対象に副官等のroleが残る場合も、`commands::target`は手動kickに限り既知のOC ADMIN / CO_ADMINを事前拒否しない。同OC・対象MID・revisionの確認、実行者のBOT mod以上、Bot自身・BOT権限保持者・未知roleの保護は維持する。LINE側の拒否は既存のAPI code付き結果として返す。roleを書き換えるAPI、KICK_OUTからBANNEDへの自動切替、処分再試行は追加しない。

`commands::execute`は--kickout / --kick-out / --no-banを対象指定・理由から除き、`manual-kick`として既存Jobに保存する。オプションなしは従来の`manual-ban`。同一のmembership要求・AdapterでKICK_OUTまたはBANNEDを送る。履歴・副官ログ・結果文面で両処分を区別し、自動処分・審議の保護条件に影響させない。

回帰テスト（smoke:oc）に退会済み副官、管理者・副官へのLINE側FORBIDDEN、各オプション、履歴、保護対象・実行権限維持を追加。文面キー・schema・BOMと追加TypeScriptの構文は確認済み。Rust toolchainがない環境のためNative buildとsmoke:ocの実行、実LINEの処分確認は未実施。


2026-12-28: 運用者指定の完全一致名による自動BOT管理者を共通権限判定へ追加。正式な現在プロフィールの `健康おじ` だけを対象にし、空白・不可視文字・履歴名・部分一致では権限を与えない。本人の所属確認、保存済み権限、処分保護の既存境界を維持する。詳細は [BOT権限](BOT.md)。
