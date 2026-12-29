# v4 时间线领域（Phase 0）

**目标：** 一份可持久化的时间线文档编译为唯一、不可变的渲染计划。预览与导出应使用同一计划，不能各自累计浮点秒数。工程事务、素材容量校验、文件访问与真实渲染属于工程/媒体模块，不在本领域重造。

## 选型与边界

- 参考 [OpenCut classic 的整数 MediaTime](https://github.com/OpenCut-app/opencut-classic/blob/cf5e79e919144200294fb9fed22a222592a0aeea/apps/web/src/wasm/media-time.ts) 和 [OTIO 半开时间区间](https://github.com/AcademySoftwareFoundation/OpenTimelineIO/blob/main/docs/tutorials/time-ranges.md) 的语义，不复制第三方实现。当前使用纯 TS/整数 tick，无 Rust、Python 或 C++ 运行时依赖。
- 240,000 tick/s 同时精确表达 24、25、30、60、24,000/1,001、30,000/1,001、60,000/1,001 fps 及 48 kHz PCM。例如 29.97 fps 每帧 8,008 ticks，第 150 帧起点为 1,201,200 ticks，即 5.005 秒、240,240 个 PCM 样本。输出帧率须可精确表达；源 CFR 采样则用 BigInt 有理数求地板值，避免浮点边界误判。源素材实际 PTS/时长/解码必须由媒体模块验证；本次不承诺 VFR。
- 主画面一轨、无缝硬切、速度固定 1x；独立音轨可多轨混合、同轨不重叠，且绝对起止点对齐 48 kHz。独立音轨不得超出画面，裁切如可能吞掉独立音轨就明确拒绝；后续可由工程命令一次同时编辑两轨，而非隐式抹音。
- 文档选择 `audioMode: "native" | "tracks"`。默认 native：仅按视频 span 原声（无原声为静音）；tracks：仅指定的音轨，无指定素材为静音。禁止两者隐式重复混入。主画面音频样本始于 ceil(ticks/5)，使用半开区间；显式音轨源也要求对齐样本网格。实际 AAC/PCM、重采样、无声与混音验证由媒体模块负责。
- Clip ID 是放置身份，assetId 是不可变素材身份。同一资产复用到多处，不允许编辑一处就修改其他源区间。所有返回计划只包含值及 ID，不包含可直接读取的任意路径。
- `trimClip`、`reorderVideoClips`、`appendVideoClip` 返回新的文档并重新验证；Undo/Redo 由工程 command repository 保存事务，时间域不再维护第二份历史。

## 对接入口

`compileTimeline(document): RenderPlan`
`mapVideoFrame(plan, frame) -> { span, frame, timelineTick, sourceTick } | null`
`sourceFrameAtTick(sourceTick, sourceRate)` 为 CFR PTS hold 策略，区间右端排除。
`frameToTick`、`ticksPerFrame`、`audioSampleAtOrAfterTick` 及 IO 边界转换。
空工程可以编译为零帧；实际导出必须由媒体模块拒绝零帧，不能把空工程假称为有效视频。

## 证据及下一步

`pnpm exec vitest run src/v4/timeline/timeline.test.ts`：
- 18 项 targeted test 通过（含 149/150/151 输出帧对照，24/1.001 源 A 第 143 帧；30/1.001 源 B 第 8、9 帧；样本 240240/232232，重用 A 不受另一放置的 trim 影响）。
- 负向验证错误/重叠的媒体区间、重复 ID、非帧对齐、原声/独立轨同时使用、超出画面导致音轨丢失、非法顺序。
- 纯领域测试证明映射和命令值结果，**不证明 FFmpeg 实际呈现或 UI 中定位正确**。接下来对照 CFR 烧录帧号/PCM marker（实际 MP4 解码，暂停/单步和连续播放），验证媒体编译器使用相同映射并与持久化 Undo/reopen 联通。VFR、变速、叠化、字幕、代理缓存、3D 同步待后续实测。
