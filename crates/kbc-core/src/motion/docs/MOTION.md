# DiscordのMotion RendererをLINE Coreへ移植

2026-10-03。Discord v2 commit 02e6e9bのmotionモジュールを参照。描画アルゴリズムを引き継ぎ、Discord TaskRuntimeへの依存を共通Media Workerの小さなContext/Artifactへ置き換えた。入力・素材解決はcommands/search、取得はAssetService、実LINE送信はAdapterが所有する。

| モジュール・主要関数 | 働き・関係 |
| --- | --- |
| request::parse_motion_arguments | png/mp4/gif・形態・a/w/i/k・Frame/range・--fullを型付き有限Requestへ変換 |
| MotionPlan | 解決済みsprite/imgcut/mamodel/maanim path、segment、出力形式・scale |
| assets::load_motion_assets | 共有HTTP枠でsprite/cut/modelと最大4種のanimationを取得 |
| project::MotionProject::parse | cut・model・animationを検証。親参照・cycle・数値・個数を制限 |
| evaluate::evaluate | Frameの補間・親子変換・可視性からDrawPacketを作る。Discordの精度処理を再利用 |
| layout::resolve_frames/measure | segmentをFrame列へ展開し、2-passで表示範囲と有限layoutを決める |
| raster::SpriteSheet::decode/Rasterizer::render | Sprite/cutを一度展開し、再利用Pixmapへ合成する |
| MotionJob::render | Asset取得→blocking解析/計測→PNGまたはFFmpeg pipe。結果と測定をMedia Workerへ返す |
| render_mp4/render_gif | RGBAを逐次出力。前FrameとDrawPacketが同じなら描画を再利用。GIF paletteも有限sample |
| start_encoder/finish_encoder | 1threadのFFmpeg・stderr末尾8KiB・終了statusを管理。取消/失敗でkill、Windowsは非表示 |

30fps・最大900Frame、最大辺960px。PNGの面積640×480、動画480×400を上限とする。Spriteの展開は8M pixel、複製cut合計16M pixelまで。入力は資料1件4MiB、imgcut/modelの最大4,096項目、animation track16,384・key65,536を維持。上限を超える場合は無制限に拡張せず失敗案内にする。生成1件・8MiB、待機/実行期限・停止は [Media Worker](../../../docs/MEDIA.md) が所有する。

元Rendererの単体Testを大量複製せず、既存アルゴリズムを維持して実素材によるPNG・MP4・GIF・Frame数・durationとイベントループ応答を1つの [任意結合実験](../../../../../experiments/commands/docs/MEDIA_VERIFICATION.md) で確認した。NorthflankのCPU quota下の描画速度・RSSは未計測。

2026-10-03のメモリ対策: FFmpegは入力decoder・filter・出力encoderを1threadにし、frameは逐次pipeへ渡す。SpriteSheet.decodeは共通Contextへ展開予算を照会し、render_frameは16Frameごとにコンテナ使用量を確認する。MotionJob.renderは描画状態を明示dropしてから成果を確認し、container_peak_sample_bytesをstdout以外の診断ログへ出す。[Linux 0.2CPU / 512MiBでの実測](../../../../../experiments/motion-memory/docs/MEMORY.md)。

2026-10-07、生成失敗時のDiscord代行を実装。`Runtime::render_motion`が事前メモリ不足・素材取得失敗・描画/FFmpeg失敗・実行timeoutを分類し、ローカル終了後に`RemoteMotion::render`へ同じMotionPlanを渡す。入力・Frame・素材データの不正は代行しない。`RemoteMotion::download`は完成ファイルだけを最大8MiBで逐次保存し、既存Media Workerの送信へ戻す。[契約・関数・再起動・期限](../../../../../docs/decisions/MOTION_REMOTE_FALLBACK_V1.md)。代行未設定では従来どおり失敗案内にする。

`render_gif`のpalette生成も失敗時に子FFmpegの終了を待つ。`finish_encoder`は取消を待機中にも受け、終了・stderr回収後に戻る。代行の開始前にローカル描画とEncoderを解放するための境界であり、描画アルゴリズムは変更していない。

## JP v16.0.4 ARM64 との対応

- project::parse_animationは0046ece0に合わせてヘッダーの先頭3整数とキーを原本順に保持する。ver.0ではpower=0。原本の最終キー、0046f0fcの有限総数・無限の区別、Botの表示用区間を独立して保持する。
- evaluate::integer_poseは全トラックを反映してから親グラフを検査する。-1は根として有効。evaluate_trackは原本順の左閉右開区間を選び、easing=2はpowf→sqrt→mul_add→truncで0046ff24と0046ff40を再現する。calculate_transformsは親→子の順。根の平行移動にはアニメーションの加算値を渡す。
- layout::packet_boundsは可視UV矩形の角と対角線の交点をraster::quad_pointで投影する。raster::draw_quadも0,1,3 / 2,3,1で4頂点を使用し、厳密に平行四辺形の場合は従来のアフィン経路を使う。α=0は乗算も省略。
- PNG・MP4・GIFは同じ描画パケットとRasterizerを使用する。ルーノスの原本はKBC_MOTION_TEST_ASSETSにImageDataディレクトリを指定して、cargo test -p kbc-core original_attack_key_boundaries -- --ignored で検証できる。端末上のGPUとBotの最終画素の一致は未確認。

生成代行先のDiscord Bot v2も同じトラック・描画仕様。LINEからは既存のMotionPlanを転送する。

## 無効cutと符号付き描画α

`project::parse_animation` は `0046f0fc` に合わせて有限時間の終端計算をW幅で行う。範囲外cutは読み込み可能とし、`evaluate::calculate_part_transform` で継承値を更新してから前回の行列を保持する。非描画グループ-1は行列を更新する。該当素材はシーク時に先行フレームも評価し、子への継承を復元する。トラックの存在しない部品への参照はパーサーで検査する。

頂点まではW/X幅の演算と単精度の積和を使う。255基準のαは符号付きのまま描画パケットに渡し、0で描画を省略する。CPUラスタライザーへ渡す値はtiny-skiaの許容範囲に収める。Botの素材契約は1枚のスプライトとimgcut。特殊テクスチャの参照先と端末の最終画素はKBCSのARM64比較器が扱う範囲と異なる。
