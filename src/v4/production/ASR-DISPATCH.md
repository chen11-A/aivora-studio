# 实际配音的 ASR 字词证据后台桥接（无真实远程调用）

`prepareSpeechAlignmentJob(repo, capability, {lineId, language, audioClipId, episodeId?, diarization, languageCodes?}, tools, signal?, now?)` 读取已有 speech binding 的精确当前分集、已采用导演镜头/原台词、字幕语种版、原声文件、实际独立音轨放置范围。只接受完整已采用的短段 WAV，不自动切取未知范围，不上传整集。音频的实际 FFprobe 样本数和 FFmpeg 解码通过后，编译正式 Gemini Transcribe verbatim word timing 请求；工程预期台词只做本地比较，绝不发给识别模型。准备对象在 backend 内部使用，不把音频 base64 或密钥暴露到 UI。

`dispatchSpeechAlignmentJob(repo, prepared, deps)` 重用现有 capability、授权、backend-only grant-only proof、同一 app-global SQLite DispatchLedger；缺真实可信赠金-only证明不发送。重新核对当前 binding 与已批准源 WAV 的 SHA-256/实际字节数，杜绝同长度被覆盖文件误发。本次传输仅发送已批准的真实音频字节，单次受控请求，取消/超时/错误不自动重试。返回后用实际 adapter 解析结果+ledger 回执调用既有 `repo.saveSpeechEvidence`；未审核的证据能关闭重开；若字幕、镜头或音轨已变而原声仍核实，晚到结果留作 stale，不采用。如果原声在等待中丢失、损坏或被替换，现有 repository 验证拒绝保存本地证据，账本仍记录可能付费，绝不假造恢复或重复生成。

既有 `repo.listSpeechEvidence` 与 `repo.suggestStoredSpeechCue` 是审查入口。说话人分离标签不是角色身份，不自动关联；没有真实时间的词不补时间；任何人工建议不等于字幕已修改或音轨已重新对齐。现有 UI 的明确人工审查应继续使用原接口，不能任意保存 renderer 合成证据或传输用户素材。当前没有实际 provider-enforced credits-only 权威，生产账户页面不能据此打开远程派发。

测试实际生成 2 秒诊断 MP4 与 24kHz 1 秒静音 WAV，验证精确的已采用音频区间、注入正式响应 JSON、实际上传字节和请求形状、同大小损坏文件零 POST、当前证据及迟到的 stale 证据、账本防重复、SQLite 重开和人工字幕不被覆盖。诊断静音的假定文字由模拟响应提供，不是对实际音频内容识别的验收；无真实模型、真实用户账号、付费或真实赠金扣费。

## 独立原声试听（本地，不调用识别）
在剪辑的字幕面板可试听待绑定音频的已选源范围、已绑定的语种音频，以及当前有效语音证据对应的原声。
只读当前工程/修订/分集/字幕/语种与实际内容寻址资产；历史证据不可作为新试听依据。当前支持可精确核验的短连续 PCM WAV（沿用实测 WAV 的 16 MiB、15 分钟和整数时间基约束；实际验证 24 kHz 单声道与 48 kHz 双声道）。其它音频格式仍沿用原绑定流程，试听失败不改变绑定。
部分范围按原生样本切取，保留原 PCM 编码、采样率、声道与声音内容，独立核对解码样本数、零起点、源/缓存摘要及实际样本摘要，不做重采样、音量、混音或静音误判。完整窗口保留原 WAV 字节。
只将主进程拥有的短期缓存以私有媒体 URL 送入原生播放器，选择/工程修订变化或关闭试听撤销 URL；迟到结果不发布。播放原声暂停整集播放器，重新播放整集结束试听。不会修改已有配音、字幕、证据、时间线或审批，也不证明台词正确、语速或表演达标。静音和非音乐标记测试不是实际 ASR 或演员验收。

样本区间依据 [FFmpeg atrim](https://ffmpeg.org/ffmpeg-filters.html#atrim) 的 start_sample/end_sample（半开边界）和 asetpts；播放器沿用 [Electron stream protocol](https://www.electronjs.org/docs/latest/api/protocol/)。
