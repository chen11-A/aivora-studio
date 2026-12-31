# v4 时间线领域（Phase 2）

**目标：** 一份可持久化的时间线文档编译为唯一、不可变的渲染计划。预览与导出应使用同一计划，不能各自累计浮点秒数。工程事务、素材容量校验、文件访问与真实渲染属于工程/媒体模块，不在本领域重造。

## 选型与边界

- 参考 [OpenCut classic 的整数 MediaTime](https://github.com/OpenCut-app/opencut-classic/blob/cf5e79e919144200294fb9fed22a222592a0aeea/apps/web/src/wasm/media-time.ts) 和 [OTIO 半开时间区间](https://github.com/AcademySoftwareFoundation/OpenTimelineIO/blob/main/docs/tutorials/time-ranges.md) 的语义，不复制第三方实现。当前使用纯 TS/整数 tick，无 Rust、Python 或 C++ 运行时依赖。
- 240,000 tick/s 同时精确表达 24、25、30、60、24,000/1,001、30,000/1,001、60,000/1,001 fps 及 48 kHz PCM。例如 29.97 fps 每帧 8,008 ticks，第 150 帧起点为 1,201,200 ticks，即 5.005 秒、240,240 个 PCM 样本。输出帧率须可精确表达；源 CFR 采样则用 BigInt 有理数求地板值，避免浮点边界误判。源素材实际 PTS/时长/解码必须由媒体模块验证；本次不承诺 VFR。
- 主画面一轨、无缝硬切、速度固定 1x；独立音轨可多轨混合、同轨不重叠，且绝对起止点对齐 48 kHz。独立音轨不得超出画面，裁切如可能吞掉独立音轨就明确拒绝；后续可由工程命令一次同时编辑两轨，而非隐式抹音。
- 文档可选择 `audioMode: "native" | "tracks" | "mixed"`。既有 native 和 tracks 语义不变：前者保留视频原声，后者仅独立音轨。mixed 按每一放置明确归属：native-mix（完整原声）、clean-ambient（作者确认无对白的环境原声）、replace（明确以独立声音替换）、mute（静音）。后两者不参与原声。独立轨明确 dialogue/ambience/sfx/music，gain 为线性 0..2；编译拒绝原生混音与独立对白重叠、重复叠加同素材声音，不假装自动分离人声。仅指定音轨或原声可提供真实声音。主画面音频样本始于 ceil(ticks/5)，使用半开区间；显式音轨源也要求对齐样本网格。实际 AAC/PCM、重采样、无声与混音验证由媒体模块负责。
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

## Phase 2 取舍与对接

[Kdenlive 编辑与群组](https://docs.kdenlive.org/en/cutting_and_assembling/grouping.html) 描述了画音关联剪辑以及解除关联/静音的两种操作；
[OTIO 时间区间](https://opentimelineio.readthedocs.io/en/latest/tutorials/time-ranges.html) 区分 source 与 parent 时间。采用当前唯一整数时间轴+
独立绝对音轨，而不引入第二套剪辑器。源时间由素材开头计（视频源含原声音频偏移由 media 对齐）；独立轨可提前/延后跨剪点形成 J/L cut，同轨不可重叠，全片范围不可越界。画面 ripple 默认不移动绝对音轨，明确避免自动吞字或误移动独立音轨。分割/滚动编辑一次返回完整新文档，调用现有 replaceTimeline 命令形成一次 Undo。真实素材时长与可用源 handle 由 core/media 校验。

- splitVideoClip(doc, trackId, clipId, atFrame, newClipId)：分割点为整条时间线全局帧，左右保持同一素材及原 shotId；新 occurrence ID 独立。
- rollVideoCut(doc, trackId, leftClipId, rightClipId, deltaFrames)：相邻剪点双边同步增减，片长总和、其它放置和绝对音轨不变。
- appendAudioClip、moveAudioClip、setVideoAudio、setAudioGain：独立音轨绝对时间、显式归属与线性增益的可逆编辑。
- validateAudioOwnership(plan)：编译与媒体消费者共享归属门禁，防止未申明混合或叠加同源。clean-ambient 是作者确认，不是自动识别；叠加不同素材中的重复语义仍需实际音轨证据。

Phase 2 单测在 30fps 的 60 秒/8 镜/7 接缝中逐对照源区间（1800 帧/2880000 样本），分割后全片 1800 帧映射完全一致。还覆盖 roll、J/L、增益、原生混音和重复素材拒绝。纯领域证明不等于 FFmpeg PCM、真实 UI 操作或 3D/视频真实艺术一致；变速、停帧、转场、VFR、自动人声分离仍未实现。

## P3C 显式变速/定格

[OTIO 的 LinearTimeWarp/FreezeFrame](https://opentimelineio.readthedocs.io/en/latest/tutorials/otio-serialized-schema.html)
把时间效应与源区间关联；特别是 OTIO time_scalar 本身不修改容器时长。
[FFmpeg filter 文档](https://www.ffmpeg.org/ffmpeg-filters.html) 的 setpts、fps、atempo 是不同处理步骤，
单用 setpts 或容器 fps 不等价于准确变速，更不保证声画同步。
因此继续使用已有的唯一整数时间线：`retime:{kind:"speed",num,den}`（正有理数），
呈现时长 = 源时长 × den/num，必须精确整数 tick 并按输出帧对齐；
`retime:{kind:"hold",outputFrames}` 保持 sourceInTick 停留指定画面帧数。
`mapVideoFrame` 提供 sourceIn + floor(输出偏移 tick × num/den)，hold 则不移动源时刻。
媒体结合真实 CFR 采样，Stage 使用原表演轴采样同一个源时刻。这里没有插帧、VFR 或模型生成。
`mapSourceRangeToPresentation` 反向映射字幕区间采用 ceil 边界，避免二次浮点时钟；
变速、定格字幕显示只是画面参考，与真实声音对齐需重新复核。旧字幕 basis 包含 retime。

原生可听混音明确拒绝非 1×/hold；需要先选择静音/替换或独立音轨。独立声音绝对区间保持不变，
不自动拉伸、改变音高或重做现有声音；如果片长变短吞掉声音则拒绝。
`setVideoRetime`、trim/reorder/ripple 均重新计算呈现时长；变速与定格暂不支持 split/roll（明确拒绝）。
1× 原有行为不变；不宣称支持叠化、多画面轨或可编辑 NLE 变速交付。
纯领域单测对照 0.5×/2×、非整比例的反向映射、固定源 tick、阶段中点、源字幕、独立声音、拒绝原生变速，
真实 FFmpeg 解码/预览/音频 sample 由 media 消费者验证。

## P3D 叠化：明确真实 pre-in handle，不改变片长

[OTIO Timeline Structure](https://opentimelineio.readthedocs.io/en/latest/tutorials/otio-timeline-structure.html)
将转场建模为素材相邻区间，转场不增加总轨道长度；[MLT transition](https://www.mltframework.org/docs/mlt%2B%2B/)
组合两路实际输入帧；[FFmpeg blend](https://ffmpeg.org/ffmpeg-filters.html#blend) 则允许逐输出帧权重表达。
本轮选择可验证的单向 pre-cut 溶解，不另造时间轴，也不使用静帧假装第二条视频。

- 右镜头记录 `transitionIn:{kind:"dissolve",frames:N,leftClipId}`，左侧 ID 明确关联，非法换邻居不能被自动重新绑定。
- `setVideoTransition(doc,trackId,rightClipId,{kind:"dissolve",frames:N})` 原子设置；省略最后参数清除。N>=2、N 不超左镜头帧数、右镜头入点之前必须有 N 个输出帧的真实源区间，左右均需正常 1×。trim/roll 修改剪点后重验证可用范围，不截断转场；影响转场的 split 或非1×/hold 明确拒绝。调序仅在原关联邻居仍按原顺序相邻时允许。
- 在 [cut-N,cut) 既有输出帧内，A 使用原左镜头源采样，B 使用 `[B.sourceIn-N*ft,B.sourceIn)`，第 i 帧权重 B=i/(N-1)，A=(N-1-i)/(N-1)，端点准确 0→1。剪点及片长、原生音频和独立音轨保持不变（B pre-in 画面不隐式混入 B 原声）。不支持隐式音频叠化；声音可独立做 J/L。
- `RenderPlan.transitions` 保存明确窗口及 handle；`mapVideoFrame(...).contributors` 返回实际两路素材及精确权重，主 span/sourceTick 保留硬切音频/字幕锚点。字幕 basis 含转场变更，不声称合成期间已验证对白。
- `validateTransitions(plan)` 可用于媒体边界重新验证声明与编译窗口完全匹配。
- `sampleStageFrame` 在双源窗口不返回单个姿态；`sampleStageContributors` 提供各自的来源、权重与可用表演样本，未覆盖的源 handle 明确为 null；该窗口不可被误称为单一准确的 3D 指导片。禁止将单侧姿态等同于叠化像素。
- 60s/1800帧八镜七窗口单测验证首尾、中段权重、pre-in 源区间、无重计时长、硬切音频、字幕和舞台身份。这只证明真实媒体消费者的严格时间合同；实现和实测 FFmpeg 双路像素合成后才能认定可用。NLE 交付应先拒绝未验证的叠化表示。

### 普通独立音频混音控制

片段及音轨可选 `muted:true` 与已设基准 gain 独立，解除静音删除此标记；同一片段被任意一层静音时，编译的有效 gain 为 0，仍保留真实源区间和音轨身份。更改音量/片段静音/整轨静音使用同一项目修订与单次可撤销命令。恢复参与声音必须重新通过混音归属和重复声音校验；不隐式调整其他轨。字幕派生配音的严格源定位与单位增益居中合同不变，暂不开放这些普通混音控件。已有主混音、整轨 PCM 和 ducking 消费有效增益；不支持相关效果的 OTIO 与 Kdenlive 包仍明确拒绝，成片与已有可移植文件交付保留有效混音。
