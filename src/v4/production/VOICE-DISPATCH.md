# 配音生成候选（后台，真实服务仍停用）
`prepareVoiceJob(repo, capability, {shotId,beatId,voice,style,subtitle?:{lineId,language}})` 只允许当前分集、已采用导演方案中的确切对白及其角色身份。默认选原文对白；显式选择当前字幕语言变体时，绑定其准确文本、版本和人工编辑状态。预设声线及表演指导独立，不将表演文字混入原台词；不上传角色图片/语音、不复制音色。准备对象须来自本进程，可信能力和授权均不可由 renderer 自行声明。

`dispatchVoiceJob(repo, request, tools, deps)` 使用现有官方 Gemini TTS Interactions 适配器和应用全局 ledger。账户/声线/原文版本、具体请求及可信 credits-only 权威必须匹配；实际赠金-only权威当前未接入，不能从余额、会员或目录推断。缺证据 0 POST，失败/取消不重试。本模块测试使用注入 transport 和合成语音格式诊断信号，不代表真实朗读质量。

正式字节到回片：实际单声道 24kHz PCM WAV，原始 RIFF/数据块、样本数和摘要验证，受管路径 importMedia 通过 FFprobe 实际解码时长和采样率核对（240000 tick/s，每原始样本 10 ticks）。SQLite `generated_voice_candidates` 原子写入独立候选证据和有实际文件的工程音频资产，与 app-global ledger 的真实响应 ID 一致，保存源绑定、已请求预设 voice/style、WAV 摘要、样本数、AI-generated 标记，无密钥、账单证明或账户信息。

`repo.listGeneratedVoiceCandidates()` 关闭重开可见，动态 current/stale、registered/verified；用户 Undo 改稿/采用方案后，证据仍在，原文件不删除。若先前同哈希素材的手工登记被撤销，证据仍保留真实文件记录，但 registered:false，不自动补注册。不自动采用、覆盖字幕、改变音轨、压缩语速或伪造词时间；`suggestGeneratedVoiceSource(candidate)` 仅给当前且已验证已登记的完整音频区间，仍需用户明确采用到正确字幕行，现有 compileVoiceTracks 的剪点/时长/重复音轨等检查必须通过。原始 TTS 候选并不证明实际听到台词、人物表演或准确词时间；后续独立 ASR 证据及人工核查才可判断。

如已开始派发、服务返回前本地版本已改变，现有 TTS adapter 只返回 stale ID，无回片字节，因此不能声称该音频已保存。若回片完成后导入中依据变化，独立表保留真实音频为 stale 候选。外部账本不因本地 Undo 回退或生成成功自动核销。无真实模型调用、付费或读取真实密钥。
