# 导演远程候选（后台桥接，未启用真实派发）

`prepareDirectorJob(repo, capability, { maxOutputTokens, targetSeconds?, maximumShotSeconds? })` 从当前已确认、原文绑定的提纲及项目帧率编译正式 Gemini 或 OpenAI 结构化请求。其返回的 immutable `PreparedRequest` 是待审预览，**不是已授权请求**。目标摘要覆盖整个提纲及帧率；编辑后需重新准备。请求仅发已确认剧情提纲和最小节拍估计，不发工程路径、API key、素材、整个项目或工具权限。远程模型只提交镜头标题、连续节拍 ID、帧数，台词、说话人、场次和参考身份由本地原文证据生成，不能被模型改写。结构、节拍覆盖、精确原台词及字段、时间轴整帧和最小计划时长均必须通过现有校验。

`dispatchDirectorJob(repo, request, deps)` 只接受本进程后端准备对象，调用既有受保护适配器。必须使用独立的可信赠金-only证明、明确请求授权、全应用 SQLite DispatchLedger、当前模型能力、密钥解析器、明确 transport、timeout/cancel。服务响应只产生候选；写仓库时再检测当前目标，不自动采用。候选 proposal ID 包含 ledger request ID，便于查关联记录。请求已经发送但超时/失败不自动重试，不自动释放费用。仅当采用时原子仓库命令检查当前提纲。未确认真实服务输出或实际计费。

**当前应用限制**：ProviderSettingsStore 目录发现及路线选择仅是配置，billingScope 未验证，canDispatch:false。没有真实 provider-enforced credits-only authority，不可把 UI、余额、会员资格或目录结果当授权；本版本不提供 IPC 派发、不读取真实密钥、不调用远程付费生成。导演本地草稿仍可用。未来受信后台取得可信独立证据后，显示 immutable request 与明确 consent，使用此桥接而非让 renderer 任意提交 POST。局部测试的合成授权仅存在测试文件，不可迁入产品代码。

其他路线尚待接线：现有正式生图 adapter 的 bytes/digest 需实际解码后 importMedia + addAssetCandidate 的原子/当前身份核验；TTS 需同一声音合同与原台词版本、实际 WAV 而不是计划时间、独立候选/人工审核；ASR 需经批准真实音频及现有 speech evidence binding、adapter 结果与可信 ledger 绑定；Omni 已有 production 桥接但未作为可用远程 UI 派发。以上与真实模型回片、赠金归因、视觉表演质量是不同验收门槛。
