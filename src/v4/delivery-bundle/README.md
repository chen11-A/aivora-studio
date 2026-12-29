# 多语便携交付包（F10/F11）

`exportDeliveryBundle(request, resolveAsset, outputDirectory, tools, signal?)` 读取已确认的工程/分集/修订和每种语言独立的最终 RenderPlan、SubtitleDocument。所有源媒体使用工程库存内容摘要、私有核验复制件与只读解析；不会自动更换某个语种的音轨、源音乐、取景或对白。明确声明的独立配音必须通过 `compileVoiceTracks` 的时长/字幕锚点，并在实际最终时间线上有对应的确切轨道和范围；旧语种的字幕配音轨拒绝。语音内容/自然度尚未听验。

使用现有 exportMp4/renderPcm/compileSubtitles 生成每个语种的：
- 实际 MP4：原画面不烧字幕、按选定音轨混合的 AAC 交付；
- UTF-8 SRT 与 ASS 独立字幕文件（ASS 接收端需有适用字体，非烧录效果）；
- 全长 48kHz 立体声浮点无损 PCM 混音母带；仅对实际存在的独立音轨生成同长 WAV，保留音量、源区间及绝对位置；
- 有 native 原声参与时如实记录为 native-mix / 作者声称的 clean-ambient，绝不标为已分离的 M&E。画面原声不可冒充独立对白或环境干净 stem；显式音轨也只代表实际设置，不证明音频语义分类；
- 画面母版单独 stream-copy MP4，无音频、无字幕烧录；使用官方 [FFmpeg stream copy](https://ffmpeg.org/ffmpeg.html#Stream-copy) 和 [hash muxer](https://ffmpeg.org/ffmpeg-formats.html#hash) 对真实解码 yuv420p 逐像素字节流计算 SHA-256，另绑定源素材哈希、裁切、帧率、尺寸、帧数、镜头/take ID。只有两个实际画面摘要和源/切点依据完全一致时才共享画面母版。AAC 非 PCM 样本逐字相等；本轮没有暗中响度归一化。

清单 manifest.json 最后发布；任一文件的 SHA/字节数、实际媒体帧数/样本数、相对路径均验证。验证读取全部交付内容，不再读取原媒体或依赖绝对源路径。通过相同文件系统的独占目录与无覆盖链接发布；取消/失败时清理自身文件，不覆盖同名文件。manifestDigest 可与已批准清单独立核对，不声称数字签名。仅导出已表达的硬切/轨道/字幕，调用者必须声明其他启用功能，不能默默丢失。不是 OTIO/NLE 原项目、无接收客户端验收结论。

实际 FFmpeg 回归使用原创色块合成画面和诊断音频标记，不是真实对白/音乐。验证中文/英文两种独立配音实际 PCM 频率不同、共享真实画面、第三种原生混音保留但不共享不同画面；检查独立音轨、逐样本数量、SRT/ASS、移动目录且原素材离线后的验证、摘要篡改/越界路径/错配语音/未知功能/取消拒绝。未调用付费服务。
