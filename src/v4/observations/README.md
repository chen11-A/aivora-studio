# F08 本地画面观测与导演反馈依据

`createObservationEvidence` 从明确选定的源素材身份、take ID、镜头 ID、工程 revision、SHA-256、素材范围创建独立证据。调用方可附加已确认的 referenceDigest，保留参考变化的失效依据。采用实际 [ffprobe](https://ffmpeg.org/ffprobe.html) 的 decoded best-effort PTS/time base 和 [FFmpeg select / tile](https://ffmpeg.org/ffmpeg-filters.html) 真实解码。只支持已经通过现有 probe 的 CFR 视频；按源帧时间戳选批准半开区间内首、中、尾和最多 3 个关键时刻最近的帧，记录原始 PTS、第一帧 PTS、时间基、源帧索引以及基于原点的整数 tick（向下取整，不把 nominal FPS 当实际 PTS）。A/B 同一镜头两个不同 take，接缝必须有先后镜头及每侧的批准区间，最多 12 帧。

写入前后核对原素材摘要，实际解码从核验过的私有复制件进行。每帧 320×180，比例适配加黑边；按 manifest 帧顺序排列 3 列 JPEG 拼图，最后一行空格为黑色。每张图带独立 byteLength/SHA-256 及完整证据摘要，目录不覆盖，manifest 最后发布。证据只包含 PNG/JPEG 图像，无音轨，不是连续运动或表演证明。原素材、镜头、时间线或采用状态不变。

`readApprovedObservationEvidence` 仅接受同一工程、当前 basis 摘要、证据摘要以及明确的个人帧 ID 集合或整张 contact sheet；回传验证过的实际图片字节及 MIME/摘要，无文件路径或凭证。总量最多 8 MiB。后端实际发送前应再次核实当前依据、用户明确同意上传的证据及真实预算来源；传入 getter 可在本地读证据前后复核。此模块不提供 provider 派发、预算保证或账户授权，也没有联网。官方 [Gemini 图像理解](https://aistudio.google.com/docs/image-understanding) 支持 inline image 等形式；未来 adapter 应使用批准的真实 bytes，不上传整片或未批准素材。

`recordObservation` 接受独立人类或模型 provenance、具体事实（报告者的陈述，未自动证实）与建议、对应帧 ID；模型置信度为自报，不是技术 QC/艺术分数。迟到结果保留为 stale 历史观察，不会作为当前结果应用，更不会修改锁定故事、资产采用或下一镜参考。需由已有工程命令另行审核采纳。不能仅凭静帧推定动态动作正确、对白说话人、声音、可读时长或片段优劣。

核验：真实 FFmpeg 生成不同色块切换的有声音轨合成视频，按非零源区间抽帧，核对解码画面及拼图颜色、PTS/帧位置、无音轨、A/B 比较和接缝两侧、不可覆盖、改素材、取消、恶意/过期批准、迟到回复及修改证据后拒绝。没有真实 VLM 回片或外发请求。
