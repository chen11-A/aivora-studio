# F09 — 明确选择 VFR 工作副本（非静默转换）

`inspectVfrSource` 读取本地文件 SHA256，实际 ffprobe 解码 PTS/帧时长，输出时间基、名义/平均帧率和实际最大持帧，原始音频每帧样本数/时钟；不按名义帧率猜测 VFR。 `normalizeVfr(path,newPackageDir,{frameRate,maxGapTick,maxOutputFrames},tools,signal)` 要求调用层明确选择项目目标帧率、最大可接受持帧与帧数预算。已验证 CFR 不必创建副本。拒绝非递增、含糊终点、长间隙超过明确阈值，不以自动插值掩盖中断。当前支持单主画面、8 位 yuv420p 非 HDR 逐行偶数尺寸、无旋转，至多一条单/双声道音轨；原音频先于首画面或不连续暂拒绝，不丢弃原素材或声轨。

- 输出新目录含 `original.media`（原字节 SHA256）、`normalized.mov`（实际 lossless H.264/yuv420p + float PCM）、`manifest.json` 作为完整提交标志。没有采纳/覆盖操作；调用者显式将工作副本导入 CAS，保留原文件与关系清单。
- 独立整数/rational oracle 为每个 output frame 记录其精确 tick、原 decoded ordinal/PTS。目标帧数是源视频排他时长向上对齐目标帧，清单明确记录变化量；所有导出原始画面与目标实际解码画面逐帧 SHA256 对照，不允许悄悄错一帧。
- 原音轨按同一视频源时钟计算偏移，输出时保持原采样率、声道、完整实际解码样本数；偏移只能量化至最近单个样本，清单记录量化差值，并用实际输出 PTS、样本数与全流 float PCM SHA256 验证。音轨不截断、不凭空配音。
- 外部原文件处理前/发布前验证哈希，新目录无覆盖链接，清单最后发布，失败清理本操作独占链接。没有修改用户工程或模型调用。
- 测试真实 8 帧 VFR 时间戳 0/.1/.2/.5/.6/.7/.8/.9s，明确 20fps 和 30000/1001fps 两种目标、实际逐帧亮度、+.2s 音频偏移和 28800 样本的完整 PCM、原字节与新目录不覆盖、上限/负偏移/取消拒绝。

参考 FFmpeg 官方文档： [fps 与 tpad](https://ffmpeg.org/ffmpeg-filters.html#fps)、[framehash 与 hash](https://ffmpeg.org/ffmpeg-formats.html#framehash)、[ffprobe -show_frames](https://ffmpeg.org/ffprobe.html)、[MOV muxer time scales/edit lists](https://ffmpeg.org/ffmpeg-formats.html#mov_002c-mp4_002c-ismv)。
