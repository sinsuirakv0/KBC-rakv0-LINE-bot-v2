# LINEJSの採用版

2026-10-18、npm registryの`@jsr/evex__linejs`の最新公開版3.5.0を確認し、package.json / lockのaliasと対応typesを3.4.2から3.5.0へ更新した。過去の実験資料のversionは当時のまま残す。

公開tarballと既存のrequest/mod.ts、service/auth/mod.ts、push/connManager.tsを照合した。requestCoreの引数・SDK自動refresh条件（MUST_REFRESH_V3_TOKEN）・refreshTokenのrotation保存は同じ。3.5.0のPUSH変更は既定の通知取得・noopの非同期失敗をcatchするものだが、Botは該当handlerを独自実装へ置き換えており、SDK更新だけで今回の認証失敗から復旧するとは扱わない。

requestCore / fetch / fetchPushの境界、service 3のsign-on、Thrift型、refreshToken更新をオフラインで確認する。依存の更新でProtocolは変更しない。npmのlockのintegrityで配布物を固定し、node_modulesの独自パッチは追加しない。

検証: TypeScript check/build、smoke（実SDK transport・Thrift・PUSH）、smoke:oc、smoke:skd、smoke:persistenceを3.5.0で実行。実LINEの認証更新・配備後の長時間接続は未検証。

## 2026-12-20: 3.6.14

JSR npm registryで最新公開版3.6.14を確認し、alias・lockを更新した。公開配布物のTalkService.sync / sendMessage / unsendMessage、E2EE.decryptE2EEMessage、OBS uploadMediaByE2EE / uploadObjTalk、Thrift型を照合した。通常TalkはSDKのPolling.listenTarget既定[3, 8]、ConnManager.buildAndSendSignOnRequestとTMoreCompact/TCompactの応答処理に沿ってPUSHへ統合した。内部TMoreCompact parserのinstanceで64bit revision精度と破損フレーム上限を補う。node_modulesの独自パッチは追加していない。TypeScript型検査、Rust Native build、実SDKのmock transportを含む smoke:talk / smoke:talk-core と従来の全8種Smokeは成功。実LINEの認証・長時間受信・復号とメディア配信は未検証。[通常Talk仕様](TALK.md)。

追加PUSH検証は [通常Talk](TALK.md) を参照。


同日、旧Botの3.1.4と現行3.6.14のE2EE実装を比較した。公開鍵cacheのscope変更、最新鍵negotiateと世代指定getE2EEPublicKeyの差を確認した。SDKの復号と暗号処理を利用し、Adapterでは入力byte列保持・読み取り専用の世代指定復旧・安全な失敗分類を補う。実暗号chunksのオフライン試験と運用ログの詳細は [通常Talk](TALK.md) を参照。
