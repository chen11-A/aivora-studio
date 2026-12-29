# F08 本地画面观测与导演反馈依据

`createObservationEvidence` 从明确选定的源素材身份、take ID、镜头 ID、工程 revision、SHA-256、素材范围创建独立证据。调用方可附加已确认的 referenceDigest，保留参考变化的失效依据。采用实际 [ffprobe](https://ffmpeg.org/ffprobe.html) 的 decoded best-effort PTS/time base 和 [FFmpeg select / tile](https://ffmpeg.org/ffmpeg-filters.html) 真实解码。只支持已经通过现有 probe 的 CFR 视频；按源帧时间戳选批准半开区间内首、中、尾和最多 3 个关键时刻最近的帧，记录原始 PTS、第一帧 PTS、时间基、源帧索引以及基于原点的整数 tick（向下取整，不把 nominal FPS 当实际 PTS）。A/B 同一镜头两个不同 take，接缝必须有先后镜头及每侧的批准区间，最多 12 帧。

写入前后核对原素材摘要，实际解码从核验过的私有复制件进行。每帧 320×180，比例适配加黑边；按 manifest 帧顺序排列 3 列 JPEG 拼图，最后一行空格为黑色。每张图带独立 byteLength/SHA-256 及完整证据摘要，目录不覆盖，manifest 最后发布。证据只包含 PNG/JPEG 图像，无音轨，不是连续运动或表演证明。原素材、镜头、时间线或采用状态不变。

`readApprovedObservationEvidence` 仅接受同一工程、当前 basis 摘要、证据摘要以及明确的个人帧 ID 集合或整张 contact sheet；回传验证过的实际图片字节及 MIME/摘要，无文件路径或凭证。总量最多 8 MiB。后端实际发送前应再次核实当前依据、用户明确同意上传的证据及真实预算来源；传入 getter 可在本地读证据前后复核。此模块不提供 provider 派发、预算保证或账户授权，也没有联网。官方 [Gemini 图像理解](https://aistudio.google.com/docs/image-understanding) 支持 inline image 等形式；未来 adapter 应使用批准的真实 bytes，不上传整片或未批准素材。

`recordObservation` 接受独立人类或模型 provenance、具体事实（报告者的陈述，未自动证实）与建议、对应帧 ID；模型置信度为自报，不是技术 QC/艺术分数。迟到结果保留为 stale 历史观察，不会作为当前结果应用，更不会修改锁定故事、资产采用或下一镜参考。需由已有工程命令另行审核采纳。不能仅凭静帧推定动态动作正确、对白说话人、声音、可读时长或片段优劣。

核验：真实 FFmpeg 生成不同色块切换的有声音轨合成视频，按非零源区间抽帧，核对解码画面及拼图颜色、PTS/帧位置、无音轨、A/B 比较和接缝两侧、不可覆盖、改素材、取消、恶意/过期批准、迟到回复及修改证据后拒绝。没有真实 VLM 回片或外发请求。

## P3I 正式 VLM 后端候选桥（实际帧、模拟传输）

本次复核 OpenAI 官方 [Images and vision](https://developers.openai.com/api/docs/guides/images-vision?api-mode=responses) 的 Responses `input_image` data URL 与多图顺序，以及 [Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=responses) 的 `text.format` 严格 JSON schema。复用已有 OpenAI 视觉 adapter，不增加通用任意 URL 代理、额外模型假设或自动 fallback。当前只实现具有图像及结构化输出能力的 OpenAI API route；设置页新增“视觉观察”目录模型偏好，只显示已有视觉适配器的 OpenAI 账户，保留任何不兼容旧草稿而不给予可派发状态。没有真实账户能力验证或免费额度承诺。

后端通过 `WorkerExtras.prepareVisionObservation` 根据当前会话的观察 ID 绑定自己生成的 manifest 和目录。明确 consent 绑定项目/依据/证据摘要，选择部分真实 PNG 帧或完整 JPEG 拼图；先后核验批准源视频 SHA、素材选择及当前修订，读取实际图片字节并核验摘要。仅发送选中的静帧与匿名时间/帧顺序信息（不发送源剧本、音频、视频、未批准的图片或路径）。PreparedRequest 是后端专用，不会通过 IPC/MCP 返回图片正文。请求级费用审批和可证明 provider-enforced-credit-only 仍是两个独立派发条件，本模块不创造任何真实授权或凭证，当前 UI/MCP 没有开放远程执行命令。

回复明确 outcome：有发现时为 findings，具体观察陈述/建议须包含已批准帧 ID 和 0–1 自报置信度；没有可报告发现或证据不足时分别为 no-reportable-findings / insufficient-evidence，空 findings 合法但不代表审片通过。A/B 或接缝只批准一侧时不可宣称未发现问题，只能作有依据的单侧观察或返回证据不足。人工意见及历史非空观察兼容原记录；越界帧、重复帧、空白陈述、结论与条数不一致或非法结构均拒绝；输出模型版本须符合批准路由。记录与实际账本请求/响应/依据匹配，保存至已有 SQLite observation 表；同一请求不能写入第二份不同结果。晚到/换账户/依据或源字节变化只能成为历史记录；不会改剧本、选用候选、时间线、字幕或艺术 QC。观察历史单独标记模型候选“未人工确认”，自报置信度不作为真实艺术评分；静帧不证明动作/声音或表演质量。项目关闭/崩溃的结果如无法写入，账本仍保留费用上界，禁止自动重新提交。

测试使用真实 FFmpeg 片段、WorkerExtras 导出图像和 SQLite 工程/账本，注入假官方响应；检查 POST 字节完全匹配真实批准 PNG/JPEG、错误/过期/篡改/无批准及无赠金条件拒绝、重复请求禁止、候选与迟到结果持久化，工程采用状态不变。没有真实模型回片、创作闭环或外发用户素材。
