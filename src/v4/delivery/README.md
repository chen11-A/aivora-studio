# Phase 2 可移植 OTIO 交接包

采用 [OpenTimelineIO Timeline Structure](https://opentimelineio.readthedocs.io/en/latest/tutorials/otio-timeline-structure.html) 标准 Timeline/Stack/Track/Clip/Gap/ExternalReference。原始素材按 SHA-256 文件名复制、不覆盖；Timeline 与 manifest 保留真实源范围、轨道位置、源帧率、输出工程参数、source asset/clip/shot 标识及精确 tick、工程修订和预演/正式用途。视频源范围在源 CFR 帧网格，音轨/Gap 使用 240000 ticks/s 的 RationalTime，避免累计浮点秒。

`exportOtioPackage(plan, resolveMedia, outputDirectory, tools, {name, revision, purpose, unsupportedFeatures?}, signal?)` 仅能创建新目录，包结构：

- timeline.otio（Clip.2、ExternalReference.1，相对 `media/<SHA256>.<ext>` 路径）
- media/（原始不可变媒体字节，重复同一素材只复制一次）
- manifest.json（最后发布，含快照、轨道范围、真实探测结果、媒体摘要与时间线摘要）

`verifyOtioPackage(directory, signal?)` 使用包内清单重建标准模型核对轨道、范围、源引用、文件的 SHA；拒绝缺失或被修改的内容及包外/链接文件路径。包可搬至新目录，原媒体路径不可访问时仍可解析。验证不是接收剪辑软件已导入证明。

仅支持单连续主视频硬切；原声模式支持零偏移且完全覆盖源区间的原音轨，或独立音频轨（Gap 表示真实无声区间）。不同源帧率允许非零、与源帧网格对齐的区间，独立音轨和原声空间语义均保留。非帧对齐源裁切、混合模式、增益、原声偏移、需不同宽高比适配、外部字幕/特效等未支持项显式拒绝，不静默丢失；使用方须把任何未被 RenderPlan 表达的已启用功能传入 unsupportedFeatures 参数。源裁切及原始数据可编辑，不保证接收软件的画布缩放、帧采样、音频合成、副轨媒体解释或客户端特定效果一致。

实测：两个真实合成 24/30 fps H.264 短片、独立 WAV 和原声对照；三段画面含非零源裁切和同一素材复用，独立音轨前后 Gap，搬到含中文/空格/# 新目录，临时关闭原始文件路径仍通过验证；缺失、损坏、改时间线、输出目录已存在、非帧对齐、混合与增益、字幕均负例。另用官方 OpenTimelineIO Python 0.18.1 在隔离开发环境读取实际搬移包、核对 3 秒/2 轨/4 clip、源帧率/参考文件及序列化回读。Python 不成为应用或 CI 运行依赖。未打开 Final Cut / Premiere / 达芬奇等客户端，接收端实际重链/编辑/声画一致性尚待验收。
