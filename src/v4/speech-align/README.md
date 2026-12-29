# v4 F10 实际 ASR 字词时间证据（独立于字幕编辑和 TTS）

此模块核对实际被批准的独立短段 WAV，准备真实 Gemini Transcribe 1 官方模型请求，返回候选识别证据。没有真实账号授权或可信赠金资金证明时，远程请求默认不可派发。

## 为什么选此接口

- [Google Gemini Transcribe 1 官方说明](https://aistudio.google.com/docs/transcribe) 明确支持 v1beta Interactions 的 verbatim 识别、词时间、15 分钟内说话人分离；[REST WordInfo](https://aistudio.google.com/api-reference/interactions-api) 返回识别文本及实际 word_info 的 start_offset/end_offset，UTF-8 byte index，speaker/language。没有公开的可校准词置信度字段，故 confidence=null。官方 [文件输入方式](https://aistudio.google.com/docs/file-input-methods) 支持 inline base64 音频，本阶段只发送真实已批准 WAV 短段，不建立额外远端文件上传或持久存储。
- [OpenAI 当前 file transcription](https://developers.openai.com/api/docs/guides/speech-to-text) 推荐 gpt-transcribe（普通文本）；现有词级/分段时间和 diarization 示例使用将于 2027-02-26 关闭的旧模型。新集成不能把旧模型或普通文本假装成可靠词时间。本文不实现该路径，也不使用笼统文本模型自行推测字幕时间。

## 实现与入口

1. readApprovedSpeechAudio(path,expectedSha256,tools,signal?) 后端读取**已批准**独立 WAV 的真实 bytes（≤16 MiB），哈希匹配后写临时隔离副本，实际 FFprobe 解码 nb_samples、FFmpeg -xerror 完整解码、比对时长，要求零起点且采样率可精确映射 240000 ticks/s。本轮要求调用者先提供与当前剪辑区间完全一致的短段 WAV，不自动多上传整个原音轨，不偷偷重采样。短段长度≤15分钟；原片不可变。实际 bytes+样本数+SHA 为不可变后台核验引用。
2. prepareTranscription(capability,target,attemptId,{audio,placement:{timelineStartTick,clipDurationTick,sourceInTick?},expectedTurns,diarization,languageCodes?})。独立 TranscriptionCapability 必须经过实际账户能力验证（wordTimestamps、可选 diarization），确认正式 gemini-transcribe-1 版本 ID；模型目录列表不等于能力证据。所有本地剧情/台词身份、参考音频、剪辑范围、账号与 request ID/授权绑定。expectedTurns 仅用于本地对照，**从未发给 ASR 模型**，避免模型被源台词诱导或 Smart voice editing 改写。请求为官方 mode=verbatim、timestamp_granularities=[word]、可选 diarization_mode=speaker，真实 WAV 字节内联；store=false、stream=false，不启用自动续请求。准备对象须由本进程受信后端生成，不能从 renderer 构造冒充实际音频核验结果。工程重开后如需新的准备，按已批准素材重新核验；原 attempt/request ID 仍受重复保护。
3. executeTranscription(prepared,deps) 重用现有 Provider fundingReason、全局 DispatchLedger reserve、单次有界 transport 与 finish。预算记录中 audio task family 仍是 speech；ASR 使用独立 transcription capability，**不是 TTS adapter 或隐式付款备选**。backend 提供 resolveCredential、currentCapability/Target/Basis、approval、真实 credits-only authority。缺证据为 0 次 POST；请求已发但失败/取消/超时不自动重试或释放费用。迟到旧目标返回 stale 候选，不成为当前字幕依据。无实际可信赠金证明情况下始终不可真实派发。
4. parseSpeechEvidence 仅解析 model_output 的真实识别文本及 word_info。将 provider duration 字符串（最多 9 位纳秒）用整数运算映射主时间基；边界在实际解码音频中验证，拒绝逆序、重叠、部分时间端、非法 UTF-8 偏移及超区间，不挪动/裁短/填补错误值。上传的是精确选段，原 sourceInTick 只是原始素材出处，输出包含 clip-relative、timeline absolute 与原声 absolute 坐标。UTF-8 索引存在时核对真实 bytes 区间及文本；官方未提供 byte offset 的词不自行生成。词时间缺失/覆盖不足时明示 partial/unavailable，不得按台词长度估计时间或逐词高亮。段区间只由已实测返回的相邻词时间聚合；覆盖不完全的情况下单词独立，不跨未知文字。
5. Evidence 保存实际 audioSha256、sampleRate/sampleCount、source expectedTurns、剪辑位置、供应商回执 ID、requestedModel/returnedModel（不回显时 null）、实际 transcript、word/segment 时间、source 文本 exact/format-only/different/no-speech/no-source 比较、unreviewed/uncertainty。文本比较仅检查字面及格式化（大小写、空格、标点），即便一致也不证明表演、语义或实际声音身份。说话人标签 spk:N 是本次 ASR 的观测分组，绝不是剧中角色 ID；不能以相同台词文本或标签顺序自动绑定角色。若用户编辑字幕、识别错字修正或选择角色，需要单独保存为人工变体/批准动作，不污染原 ASR evidence，不自动覆写字幕、剧本、配音或时间线。

## 验收

真实本地非语音测试 WAV（24kHz，36000 样本、1.5秒）+ 注入 REST 响应；不是合成实际对白，也未声称语音识别准确。验证真实上传字节、官方 wire shape、无源台词上传、UTF-8 中文字节、词时间转换与原素材/时间线位置、缺失/部分字词时间、原文对比、不可信说话人身份、逆序/超区间/重叠拒绝、坏文件与错误 SHA、源修订变化、未获赠金零派发与防重复、旧回包 stale、异常额度保留。未获得或使用真实账号密钥、未打真实 ASR、未消耗 API 额度；真实文字准确率、说话人分离质量、实声对齐、听感及字幕人工采纳仍需独立授权和真实样片测试。
