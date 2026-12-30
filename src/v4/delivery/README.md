# Phase 2 可移植 OTIO 交接包

采用 [OpenTimelineIO Timeline Structure](https://opentimelineio.readthedocs.io/en/latest/tutorials/otio-timeline-structure.html) 标准 Timeline/Stack/Track/Clip/Gap/ExternalReference。原始素材按 SHA-256 文件名复制、不覆盖；Timeline 与 manifest 保留真实源范围、轨道位置、源帧率、输出工程参数、source asset/clip/shot 标识及精确 tick、工程修订和预演/正式用途。视频源范围在源 CFR 帧网格，音轨/Gap 使用 240000 ticks/s 的 RationalTime，避免累计浮点秒。

`exportOtioPackage(plan, resolveMedia, outputDirectory, tools, {name, revision, purpose, unsupportedFeatures?}, signal?)` 仅能创建新目录，包结构：

- timeline.otio（Clip.2、ExternalReference.1，相对 `media/<SHA256>.<ext>` 路径）
- media/（原始不可变媒体字节，重复同一素材只复制一次）
- manifest.json（最后发布，含快照、轨道范围、真实探测结果、媒体摘要与时间线摘要）

`verifyOtioPackage(directory, signal?)` 使用包内清单重建标准模型核对轨道、范围、源引用、文件的 SHA；拒绝缺失或被修改的内容及包外/链接文件路径。包可搬至新目录，原媒体路径不可访问时仍可解析。验证不是接收剪辑软件已导入证明。

仅支持单连续主视频硬切；原声模式支持零偏移且完全覆盖源区间的原音轨，或独立音频轨（Gap 表示真实无声区间）。不同源帧率允许非零、与源帧网格对齐的区间，独立音轨和原声空间语义均保留。非帧对齐源裁切、混合模式、增益、原声偏移、需不同宽高比适配、外部字幕/特效等未支持项显式拒绝，不静默丢失；使用方须把任何未被 RenderPlan 表达的已启用功能传入 unsupportedFeatures 参数。源裁切及原始数据可编辑，不保证接收软件的画布缩放、帧采样、音频合成、副轨媒体解释或客户端特定效果一致。

实测：两个真实合成 24/30 fps H.264 短片、独立 WAV 和原声对照；三段画面含非零源裁切和同一素材复用，独立音轨前后 Gap，搬到含中文/空格/# 新目录，临时关闭原始文件路径仍通过验证；缺失、损坏、改时间线、输出目录已存在、非帧对齐、混合与增益、字幕均负例。另用官方 OpenTimelineIO Python 0.18.1 在隔离开发环境读取实际搬移包、核对 3 秒/2 轨/4 clip、源帧率/参考文件及序列化回读。Python 不成为应用或 CI 运行依赖。未打开 Final Cut / Premiere / 达芬奇等客户端，接收端实际重链/编辑/声画一致性尚待验收。

## 实验性 Kdenlive 精确画面兼容包（独立后端入口，非默认）

Kdenlive 26.12.0 的真实接收端诊断（run 52801079514）中，标准 OTIO 的第三段非零源入点在保存及渲染后变成 0；复制同字节到不同路径仍有同样偏差。逐 occurrence 零入点 FFV1 代理的早期诊断对照在真实导入、保存、重开及渲染中 90/90 源帧正确。此证据只覆盖 3 秒、720p30、无声音合成素材。后续 FFmpeg 8 实测（run 52806734187）发现 FFV1/MKV 会将未标注范围改成 tv；改用 libx264 -qp 0 的无损 MP4 单一路线，未标注与明确 BT.709 范围的素材均在实际 30 帧像素摘要、时间戳及色彩描述对照中保持一致，仍须按实际客户端验收。

`exportKdenliveExactVideoPackage` 与 `verifyKdenliveExactVideoPackage` 在 `./kdenlive-exact` 中提供独立候选入口，不改变 `exportOtioPackage` 的通用语义：

- 根 `timeline.otio` 引用 `proxies/000001.mp4` 等已选区间的无损 H.264 零入点素材；生成时核对实际解码帧数、逐帧像素摘要及色彩描述。
- `original/` 保存完整标准 OTIO 原包及按哈希去重的原素材，只复制一份；根 `manifest.json` 最后发布，绑定原包摘要、每段原始源区间/原素材 SHA、代理 SHA/解码帧证据及额外空间用量。
- 代理只包含选中区间，接收端无法直接把选中区间两端继续延长；原始素材与原始交付另存于 `original/`，可按清单另行恢复更大源区间。实际无损 H.264 空间成本取决于素材，不能由合成样例估算。
- 仅支持无源音轨、无独立音轨、同画面尺寸同 CFR 帧率、零起点、逐行 YUV420P 方形像素硬切；按源实际色彩字段生成并核对，不猜测未标注的色彩范围。字幕（含 H.264 帧侧 A53 Closed Captions）、变速、转场、混帧率、时间码/额外数据流等不支持项明确拒绝；不把它们偷偷烘焙或删减。用户必须明确选择这一兼容交付，而非默认覆盖通用包。

实际接收端的真实音频、混帧率、转场、多语言及长片性能需独立验收；候选后端生成不等于生产兼容认证。

P3O 扩展到 28 秒有 B 帧的 720p30 实际源后，发现旧 passthrough 代理即使 72 个解码画面和 PTS 完全正确，MP4 stts 最后一帧展示时长仍可能为 0（2.366667 秒而非选区 2.4 秒）。新版明确按工程有理 CFR 输出，并独立核对所有实际解码 PTS、逐帧展示时长和 stream 整数 duration_ts；逐帧像素和原始色彩描述必须仍相等。v2 清单绑定实际展示时长证据；旧 v1 实验包没有这种证明，验证时明确拒绝作为精确兼容包，不改写或删除它，保留 original 原包及原素材后另行重新生成。局部源末尾、90 帧正控、30000/1001 和最后单帧实际媒体回归纳入验收；不由标称帧率、帧计数或浮点秒数猜测时长。
