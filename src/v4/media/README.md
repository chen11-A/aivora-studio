# V4 local media worker (Phase 0)

## Boundaries

- Backend functions in `index.ts`; explicit FFmpeg and FFprobe executable paths supplied by the app. No network, AI API, credentials, provider or NLE calls.
- Imports stream-copy the chosen regular file, hash the actual staged bytes, probe the container and frame PTS, then atomically publish by no-clobber hard link as `media/<sha256>.media`. Same content is deduplicated only after existing bytes are verified. Project/core owns path containment, asset registration and selected take references. Staged files are removed on failure/cancellation. The source is read-only.
- Phase 0 supports a primary contiguous hard-cut video track, CFR source with verified frame timestamps at the common integer timeline rates, native cut audio OR independent sample-aligned audio tracks; empty track mode is silence. Unsupported VFR, non-contiguous video, odd output dimensions or missing duration fail visibly. No still-image/alpha layers, transitions, effects, subtitles, speed changes, word alignment or local GPU features are claimed.
- User edits can continue during an export: the worker copies a RenderPlan snapshot. Original asset IDs must resolve to immutable project CAS paths. For the app integration, preview output paths are job-unique and stale responses are rejected by the UI's revision identity. The selected edit is never changed by media generation.
- Final export is a single video H.264 / AAC encode; no repeated lossy intermediate encodes. Atomic publication only after output has been probed, verified at exact target frame count, start PTS, resolution/rate, audio stream and duration. Same-directory no-overwrite hard-link requires a filesystem that supports it; choose a supported output filesystem rather than silently clobber an existing file.
- Exact settled preview maps the requested presentation frame with the shared timeline function, decodes the original up to that source frame, and uses the identical aspect-fit geometry as export. This is correctness-first, not a claim of performant long-video scrubbing; a later GOP/cache seek path needs frame-oracle tests. Probe results are bounded and reused only for matching file identity.
- FFprobe CFR verification streams timestamp evidence rather than reading all frame metadata in memory. Sources with coarsely quantized timestamps are checked against the rational CFR sequence within a native timestamp unit. Exact state is based on source frames, not nominal average rate.

## Technical decision and proof

FFmpeg CLI, already part of AIVORA, avoids additional MLT/GStreamer/native runtime dependencies for the first slice. [FFmpeg fps](https://ffmpeg.org/ffmpeg-filters.html#fps) supports rounding and start-time behavior; [trim](https://ffmpeg.org/ffmpeg-filters.html#trim) and [concat](https://ffmpeg.org/ffmpeg-filters.html#concat) support independent cuts. The renderer uses the timeline floor/hold source sampling, normalizes each clip PTS with the shared 240000 tick time base and offset, then `fps=...:round=up:start_time=0` followed by exact frame trim. One temporary sentinel clone supplies lookahead to the FPS filter, never extends beyond the already verified source range. Concat PTS are rebuilt from output frame index rather than relying on rounded inter-clip durations. FFmpeg 7.1.6 showed a critical muxing boundary: with passthrough and exact PTS the final MP4 track ended at the last frame's start and one decoded frame was lost. The encoder now sets explicit target rational frame rate, CFR mode and an encoder timebase of one frame while retaining the high-precision movie/video track timescale; decoded frame and duration checks remain strict. The seekable in-memory MP4 comparison confirmed 166 frames and 1329328 ticks rather than 165/1321320. Audio is resampled to 48kHz, cut or delayed on the sample boundary, then muxed once as AAC.

During development, FFmpeg 7.1.6 on the cloud host was exercised with generated lavfi frames via subprocess pipes, no file output: eight nonzero/zero mixed-rate offsets, 12 frames each, agreed with exact floor/hold mapping. A 154-frame two-source synthetic mixed-rate test returned source IDs [136,202,203] at output frames 149–151 and exact output PTS 1193192/1201200/1209208 at 1/240000 after sample mapping; this is a filter experiment, not a completed application export. The committed integration fixture creates its own original non-musical audio marker and four real video cuts, validates actual MP4/PNG and failure behavior when run on a writable host.

`pnpm exec vitest run src/v4/media/media.test.ts` after integrating the timeline module. For bundled tools set `AIVORA_FFMPEG_PATH` and `AIVORA_FFPROBE_PATH` (or `FFMPEG_PATH` and `FFPROBE_PATH` in test only). No skipping the actual FFmpeg acceptance fixture.

## Phase 2 混合音频与样本级工作母版

- Timeline compiler 声明每个 mixed 主画面片段的原声归属：native-mix（可能已含对白）、clean-ambient（用户明确确认干净环境声）、replace（整个原声静音，替换由显式轨提供）、mute。媒体处理不会自动识别/分离对白，也不会把混音误称干净背景。
- 独立轨角色与线性 gain 来自同一 RenderPlan；原声与显式轨在 48kHz float 域合成，混音不自动归一化、限幅或 ducking。超幅可被工作母版忠实保留，交给独立 QC/用户决策。源视频音频与视频第一帧使用同一源时钟；真正的 A 尾声/B 前置环境声使用明确源区间与总轨位置，不能重复播放同一源。
- `renderPcm(plan, resolver, outputPath, tools, signal?)` 生成新 48kHz stereo pcm_f32le WAV，验证真正解码样本数与时间；独立 PCM 文件与最终 `exportMp4` 共用音频滤镜逻辑。AAC 只验证交付格式/时长/可解码，不承诺样本相等。未在 WAV 中添加音乐；测试采用原创静态颜色和非音乐矩形标记，不宣称真实人声或音乐。
- `mix.test.ts` 实测：A gain .5→.04，B gain .5→.06，合计 .10；B +0.2 秒 AV 偏移的前置标记精确出现在样本 86400；跨切点独立对白标记样本 96000 开始，SFX 96350 开始，A 尾声到 107999；含原声对白的混音拒绝第二对白，明确 replace 后原声整体移除且只保留显式音轨，mute 输出实测零值 PCM。实测 AAC 另外验收。

## Phase 3 字幕实渲染与两遍响度

- `MediaRenderOptions` 可明确提供 subtitles:{plan,fontPath,fontName}、loudness:{targetLufs,truePeakDb,lra}。不提供保持原行为；只预览字幕不会改变音频或原素材。
- 使用字幕模块唯一 `SubtitlePlan`，比较 timelineBasis 而不仅仅比较总时长；生成同一 UTF-8 ASS，libass 应用到实际成片时间戳与 settled seek 帧。SRT 是同一字幕 cue 的文本交付；不把未验证的 ASS 特效当成纯字幕导入。测试在 24fps 13/35、41/67 帧实测中文和英文形状并核对相邻无字幕、MP4 与 PNG mask。以已许可仓库字体 NotoSansCJK-Regular.ttc（OFL-1.1-LICENSE.txt），固定 staging 文件名，不把任意用户路径拼进滤镜。libass 报告实际字族选择，缺字/字体替代拒绝发布。
- 两遍 FFmpeg loudnorm：先混音为 48kHz stereo 浮点 PCM，实际测量 I/TP/LRA/threshold/offset 和 NaN/Inf；第二遍按实际测量值归一化（FFmpeg 实际 linear/dynamic 模式写入报告）；验证归一化 PCM 的解码样本数与再次实测响度，最终 MP4 单次 AAC 编码后重新实测交付。未达目标以 withinTargets=false 报告，不假称达标。严格静音不自动增益，报告 null 响度与 silent；非静音低于测量门限或无效样本拒绝自动归一化。
- 实际音频测试用非音乐 1000Hz 工程诊断信号和原生静音，未连接模型。不把 AAC 编码后的样本认作 PCM 精确值。当前字幕样式为编译器限定样式，不宣传任意 ASS 特效、字幕动态或验收通过所有语种。

## Phase 3C 正向有理数变速与定格

- 共享编译器 `mapVideoFrame` / `validateVideoTiming` 控制源时间与总轨；非整帧源入点可以保留，速度必须导出精确整帧呈现时长，不将源时长错误视为呈现时长。
- 对正向有理数速度，按源帧阈值与速度构造可精确表示的 libav 时间基，通过 round=up 的 fps 采样实现最近已发生源帧保持；唯一 EOF lookahead 只用于确定最后一个实际映射帧，实际输出按共同计划帧数截断。定格为明确重复选定源帧、重写精确输出网格，不假装原视频真的静止或拉伸动作。
- 预览与导出相同映射，遇到无法精确表示的超大有理数时间基明确拒绝，不近似时间戳。原声不自动拉伸/变调；非 1× 或定格须明确 mute/replace/独立轨，0 gain 实际静音，1× 等值有理数保留原声。已编译独立声音留在原计划的绝对样本位置。
- `retime.test.ts` 实际 FFmpeg 帧亮度 ID验证：0.5× [1,1,2,2,2,3,3,4]；2× [0,2,4,5,7,8]；5 帧定格 [2,2,2,2,2]；24000/1001→30000/1001 的 3/2 变速 [0,1,2,4,5] + 2 帧定格；一致预览、实际 PCM 12800 onset、AAC 另测、禁止双音和原素材不变。光流补帧、速度曲线与音频变速尚未实现；叠化见下节。

## Phase 3D 实际预切点叠化

- 共享 timeline transitionIn/validateTransitions + mapVideoFrame.contributors。叠化窗口占用左镜头最后 N 个已有输出帧，不延长/缩短总片，不挪动原剪点；右镜头必须有明确真实入点前源把手，使用实际 CFR 采样而非继续复制右首帧。变速/定格参与者明确不支持。
- FFmpeg 实际 blend，归一化 yuv420p 像素的有理数 A/B 权重（不是光流或线性光颜色处理），第 0 帧 A=1/B=0，最后帧 A=0/B=1。以零基窗口的精确 CFR PTS 得出当前权重；settled preview 使用相同 contributor 的整数权重和源帧，添加字幕在合成之后。
- 真正的 A/B 视频输入单独解码，B 把手只有视频映射，原生音频仍在主镜头原剪点切换，独立音轨保留绝对样本位置，既有混音归属检查不放宽。不会隐式生成音频交叉淡化。
- 真实 FFmpeg 验证 14 帧，左 24fps / 右 30fps 源和非整帧入点，实际 luma [24,24,28,32,36,68,99,132,135,138,141,144,147,150]；中间是不同源帧的实际叠化，非伪造首帧。PCM 22400 样本，原剪点 sample 12800 前 A .1、切点 B .2 + 独立 .3，后 B .2。不够把手、伪造 transition 或重复原声对白拒绝。包含 29.97fps 全左2帧窗口真实测试。

## Phase 3D 生产路径单次 V2 合成

- `MediaRenderOptions.overlay?:OverlayPlan` 由已编译 V2 声画计划显式传入，验证当前主时间线依据以及每个叠加素材 SHA。现有 exportMp4/previewFrame 签名不变；单次合成顺序 V1 → 真实叠化 → V2 → 实际 ASS 字幕 → 一次 H.264/AAC。工作图使用 FFmpeg filter script，避免作者关键帧在 Windows 命令长度；不是预先编码基准成片再重复视频编码。音频输入索引在所有画面和 V2 输入之后，V2 不映射任何声音。
- Settled preview 用同一实际源帧/叠化贡献者、V2 关键帧像素/alpha 和最终字幕时间戳。发布前重新确认原 V2 素材，过期计划拒绝。
- composite.test.ts 真实组合验收：4 秒/120 帧，主轨叠化 top luma [66,68,72,97,122,148,150,160,162]，V2 红色实际像素 (252,0,0) 含源音频但原 AAC 解码样本与无 V2/字幕的对照完全一致，中文字实际白色 glyph 绘制在红色 V2 上且预览同帧匹配。另验两遍响度与叠化/V2/字幕同时启用、过期叠加拒绝；不虚称多层重叠、动态缩放、旋转、音频变速或真实模型调用。

### 精确定位帧内存 LRU（仅基础画面和实际叠化）

[Kdenlive 局部预览缓存](https://docs.kdenlive.org/en/tips_and_tricks/tips_and_tricks/timeline_preview_rendering.html) 把渲染后的预览缓存与源代理区分；
[GStreamer seeking](https://gstreamer.freedesktop.org/documentation/additional/design/seeking.html) 明确区分关键帧近似和准确 seek。
这里不更改时间轴、采样、解码、播放或导出引擎，仅复用已通过原预览解码器校验的 PNG。
`ExactFramePreviewCache` 以工程、修订、输出帧、完整渲染依据、工具和实际相关源文件身份为键，
初次或 stat 变化时按登记 SHA256/字节数重新核验，命中也必须核对当前真实路径、dev/ino/size/mtimeNs/ctimeNs；
修改、取消、过期修订不发布结果。命中生成新的原子 PNG 路径和新预览 token，不复用之前的 token。
默认 24 帧/16 MiB，源身份记录最多 64 个，参数可调整；取消/工程切换清理或拒绝旧上下文。
字幕及 V2 叠加当前明确跳过缓存（字体及其它依赖不在本缓存支持范围），仍使用原来的准确解码路径。

可选 `node scripts/v4-preview-cache-benchmark.mjs` 复现同一 60 秒/8 镜/混合 CFR 合成素材，
按无缓存第一次/重复和缓存 miss/hit 顺序测试，各 16 个实际独立解码 marker；报告 JSON 在 `artifacts/v4-benchmark`。
首次实测 64/64 marker 正确，16/16 缓存命中；无缓存重复 p50 219ms / p95 651ms，缓存重复 p50 7ms / p95 293ms；
仍高于 150ms 的候选 p95，并非 GUI 延迟。16 个 PNG 112915 Bytes，8 个源身份。
同机但 OS 缓存/云负载未控制，不声称首次定位加速、实际影片普遍达标或桌面 UI 输入反馈已测。
### 独立音频左右声道平衡（F09）

[FFmpeg pan](https://ffmpeg.org/ffmpeg-filters.html#pan) 支持明确的逐声道系数；[MLT panner](https://www.mltframework.org/plugins/FilterPanner/) 区分单声道平移和左右平衡。
本轮使用线性立体声 balance：先按现有路径转换成双声道，设置 -1..1，正值仅衰减左声道，负值仅衰减右声道，
未被衰减侧增益不变，无交叉馈送、增益提升、空间声场或头相关传递函数。默认 0 不插入任何新滤镜，既有 PCM 字节保持一致。
独立环境/对白/音效等普通音轨由现有声音检查器以一次可撤销命令设置；字幕派生配音轨保持居中且不可直接修改，
原生混音不冒充独立声道。导出 MP4 和便携独立 WAV 均消费同一个混音图；便携 manifest 独立 span 的非零 pan 明确保存。
未验证 NLE 声像交换，本轮 OTIO 明确拒绝非零平衡，不静默居中。

实际诊断用两路不同频率的非音乐测试信号：左 0.2 / 右 0.4，+0.5 后左 0.1 / 右 0.4，-1 后左保留/右静音，
默认 0 WAV 解码字节完全等同旧图，实际 MP4 AAC 解码验证同向变化，不改源素材，撤销/重开恢复原状态。

对白优先：当前时间线显式启用后，仅对标记为 ambience/music 的独立音轨按非零音量独立对白的放置区间进行 -9 dB 幅度衰减，48 kHz 样本级 120 ms 预进入/250 ms 释放。间隔不超过 370 ms 的对白区间合并以避免反复压低；不是 VAD/语音识别，不分离或压低视频原声、音效或对白。无有效独立对白时无影响。预览与 MP4、PCM 混合母版及独立分轨使用同一包络；便携交付清单明确记录启用状态和样本区间。OTIO 未支持该效果，会拒绝交付而不是静默丢弃。
