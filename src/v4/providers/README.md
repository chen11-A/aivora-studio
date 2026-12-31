# v4 Phase 1 远程生成合同（尚未启用真实账户）

## 范围与选型

- 采用 Gemini Developer API 的官方 **单次 unary** REST 路径 `POST /v1beta/models/{model}:generateContent`。官方 [接口参考](https://aistudio.google.com/api-reference/generate-content)、[结构化输出](https://aistudio.google.com/docs/structured-output)、[模型能力与生图](https://aistudio.google.com/docs/image-generation) 核对于 2026-12-29。仅在精确到账户、API 版本、模型版本和任务能力均已验证时准备请求；不内置固定模型名或声称所有品牌兼容。
- 对比 [Google 官方 JS SDK](https://github.com/googleapis/js-genai) 的自动 continuation 与可配置重试行为：为避免重复扣费风险，本阶段选择小型直接 HTTP adapter，不引入新依赖，禁止隐式重试、重定向、连续请求或换模型/账户。取消 HTTP 不代表厂商撤销受理或退款。
- 结构化请求以 `responseMimeType=application/json`、`responseJsonSchema` 和输出上限发送，返回后由本地调用方提供实际业务 validator；语义校验仍属于 Film 合同，不由 provider 自作主张。图像只支持在已验证 capability 中声明了 IMAGE 模态的文本生图，不含参考图编辑、视频、TTS；解析 PNG/JPEG 字节及 SHA-256，但不以文件头代替真实媒体解码。新回片始终是候选，不选中、不进工程、不覆盖文件。
- API credential 由后台根据精确 scope 解析，通过 header 发送；不是 IPC/renderer 可提交的凭据。模块不读取环境变量、已登录会话或任何真实账户，没有默认模型或隐式连接。

## 接入边界

从 `index.ts` 导入：

1. 后端从已核实的账户/模型能力创建 `ModelCapability`。仅 model-list 200 不证明该模型支持任务；未知或过期能力必须保留为 unknown。
2. `prepareRequest(capability, target, attemptId, input)` 将实际发送的 JSON 和账户/凭据版本/结算范围/模型版本/工程目标源修订一起生成不可变请求 ID。attemptId 每次授权创建一次，重复点击复用；明确的新尝试才另行授权。
3. `executeDirector(request, dependencies, validateFilmProposal)` 或 `executeImage(request, dependencies)`。调用方必须提供当前目标、当前能力、已绑定请求的费用审批、**真实的独立赠金-only证明**、后台 credential resolver、有界 timeout、`AbortSignal` 和 HTTP transport。实用 transport 可直接使用 Node fetch。执行前和返回后重查 scope/revision；应用时 Film 命令仍需原子核对源修订。
4. 远程任务登记应采用一个应用全局 SQLite `DispatchLedger` 文件，不是工程文件。对同一真实结算范围原子预算保留、写入 submitting 状态，然后才发送。两个窗口/工程/进程共享账本路径，不分配独立额度。
5. 请求响应丢失、HTTP 错误、取消、服务失败等不自动重试或解除保留；迟到的旧结果只返回 stale，不提供候选。成功 candidate 也不意味着已结算。本阶段尚未实现可信厂商账单核销，不释放任何可能已消费的保留，保守拒绝再次派发。

## 赠金限制和真实状态

Google [官方计费规则](https://aistudio.google.com/docs/billing#cloud-credits-prepay) 说明符合资格赠金优先于预付金，但耗尽赠金后预付金仍可能承担费用；并非所有赠金合格。页面余额截图、已付会员、价格估算、HTTP 200、API usage token 均不证明本次只扣赠金。本阶段没有已验证的、厂商强制赠金-only限制或与账户关联的可信实时预算来源，**verifyCreditOnly 缺省或返回 null 时必定拒绝，零次 transport 调用**。不能因用户点击确认或测试中的合成凭据来开启真实请求。这不是可用账号证明。

模块中的合成测试使用注入的 transport 和假 model/version/credential/证据，检查实际请求体和网络调用次数，不连接厂商。真实 Google 账户、真实模型支持、实际图片/语义质量及费用来源均未验证。Phase 1 软件离线流程应可独立完成，UI 仅呈现远程未验证/不可派发状态；真实小样需要额外授权且资金限制能够获得真实证据后才能开启。

## 局部验收

```sh
pnpm v4:typecheck
pnpm exec eslint src/v4/providers
pnpm exec vitest run src/v4/providers
```

测试用 SQLite 实际落盘、多连接账本、重开，验证跨项目共享预算、重复提交、崩溃时 submitting 保留，未知或过期许可、换账号/密钥/工程修订阻断、延迟回包判 stale、真实 AbortSignal 超时、HTTP 429/503、错误 JSON/语义/模型版本/截断，以及 2D 候选字节格式、摘要。下一阶段必须继续完成后端安全的能力发现、真实账单核销及受控命令入口，不能把独立 adapter 合同测试当作软件远程生成已经通过。

## Phase 3A 正式官方 API 适配（注入传输实测，未启用真实账户）

核对日期 2026-12-29。使用明确的 Google Gemini Developer API / OpenAI API 账户和官方域名。不调用个人订阅网页、Flow、ChatGPT 登录会话、逆向代理或非公开接口。

### 模型发现

`discoverModels(account, dependencies)` 是显式用户操作触发的只读目录请求：Google [GET /v1beta/models](https://aistudio.google.com/api-reference/models)，OpenAI [GET /v1/models](https://developers.openai.com/api/reference/resources/models/methods/list)。分页有界；切换账户/密钥版本时旧结果失效。目录项目统一 `listed-only`，不将列表 200、模型字符串、会员状态变成任务可用证据。建成正式 capability 仍需官方模式文档及真实账户能力验证；真实付费请求还需要独立的、可保证仅赠金支付的可信授权。未接通任何这样的真实资金证明。

### Gemini Omni 1.2 Flash

[实际官方文档](https://aistudio.google.com/docs/omni)、[Interactions API](https://aistudio.google.com/api-reference/interactions-api)。`readOmniReference` 对授权项目素材实际读字节、SHA、ffprobe 类型/真实时长，MP4 参考限 3 秒；调用方不得从 renderer 伪造元数据或绕过此读取。随后 `prepareOmniVideoRequest` 生成完整不可变请求。支持 text、first-frame、first-last、references 四个互斥模式。普通 3–15 秒，首尾 3–10 秒；参考图最多六张，视频最多三段（11–15 秒时仅一段），明确 360p/720p/1080p/4k 和 16:9/9:16，官方 1080p/4k 为上采样产物，不是原生高分生成证据。不上传音频，参考视频不表示精确轨迹控制。首尾/参考的真实字节按顺序送入正式 REST `input[].data`，不以图片标题或路径代替。为避免首次模式推断失败后再次付费，本实现首次即使用官方支持的明确 `generation_config.video_config.task`；不隐式再生成。超过本地内联安全上限 16 MiB 拒绝，不自动降低参考质量或另走上传通道。

`submitOmniVideo` 是唯一生成 POST，走 `/v1beta/interactions`，该请求固定 `store:true,background:false,stream:false,delivery:uri`（服务托管回片存储是批准内容的一部分）。必须先在 app-global SQLite 原子保留并写 submitting。解析原始 REST `steps[].model_output.content[].video`；SDK-only `output_video` 不作 REST 假设。持久化 interaction ID、受理状态、file ID 和请求 scope/target/输出参数；不保存提示词/参考媒体完整 base64 或密钥。续查 `resumeOmniVideo(preparedRequestOrReceiptId,deps)` 可凭记录的请求 ID 恢复，不要求重新读取旧媒体；每次只查原 interaction 或原 file 的状态，文件 ACTIVE 才通过固定 Google 域名 `/v1beta/files/{id}:download?alt=media` 下载；不跟随未验证 URI、重定向或额外付费生成。GET interaction 官方可能返回内联视频，支持按实际字节处理。受理 ID 丢失标 unknown，保留费用上界、不猜 ID、不重复 POST。旧目标/账户处理明确：账户凭据变化拒绝跨账号查单；旧工程修订的实际回片进入 stale 候选，不采用。输出 MP4 头部、摘要、请求时长/分辨率元数据仅是候选凭据，媒体真实解码、导入及实际时长/清晰度/声音/表演检查由后续管线完成。

[官方取消接口](https://aistudio.google.com/api-reference/interactions-api/cancel-interaction-by-id) 仅适用于仍运行的 background interaction。本 Omni 路线未验证 background 支持，明确禁用；`cancelOmniVideo` 仅停止本地查询，不声称远端取消、退款或没有计费，不发送误导性的 cancel/delete 请求。当前不实现 edit/extend、视频文件上传、60 秒单请求或超三秒控制视频，也不做隐式裁剪（应由上游制作需求确认后生成独立短参考）。无真实回片、账户权限、扣款或动作跟随实测。

### OpenAI 结构化导演、视觉及图像

`prepareOpenAiRequest` / `executeOpenAiText` 使用官方 [Responses API structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs)，明确 schema 与输出上限，store:false；本地验证语义、正常完成、拒绝输出及模型版本。视觉使用 [Images & vision](https://developers.openai.com/api/docs/guides/images-vision) 的实际已授权 PNG/JPEG 字节（data URI）、不发送路径，不假称单张图证明动态/音频。观察是候选证据，不自动改变剧情或已采用素材。`executeOpenAiImage` 使用 [Images Generations](https://developers.openai.com/api/docs/guides/image-generation) 一张 PNG，显式尺寸/质量/模型，实际 base64 字节与 x-request-id。Images API 响应不一定回显实际服务模型版本，所以该候选绑定**请求的模型 ID**，不能声称已验证服务器使用内部版本。未启用 image edits、音视频理解或工具代理。

### Gemini TTS

官方 [Gemini 3.8 Flash / Flash-Lite TTS](https://aistudio.google.com/docs/speech-generation) 明确要求 v1beta Interactions。`prepareGoogleSpeechRequest` / `executeGoogleSpeech` 使用单说话人预设音色（只有已验证的 voice capability），原文 transcript 与 `speech_metadata.style` 分开，明确 unary WAV 24kHz 单声道 PCM。实际 RIFF、PCM 格式、完整数据块和样本数校验后返回候选，标注 AI-generated；不伪造真实朗读、对齐或表演质量，不复制声线、不使用自定义 voice/voicekey、不支持多说话人混音。OpenAI [TTS 文档](https://developers.openai.com/api/docs/guides/text-to-speech) 已说明旧 /audio/speech 的 tts-1、tts-1-hd、gpt-4o-mini-tts 将于 2027-01-06 停用，新 gpt-realtime-2.1-mini 需 Realtime WebSocket；本版本未接入该传输，不用弃用路由假装正式支持。

### 计费和恢复

原有 `DispatchLedger` 的全局原子 reserve 与旧请求防重保持。新增持久化视频回执与 `settle(requestId,verify)`：只在已有厂商回执/终态、后台可信独立核销证明含一致 request/billing/providerReceipt ID、实际赠金扣款不超过保留上界时记录 debit；未知、超上界或无可归因凭证始终保留。后续当前可用赠金凭证必须已反映远端实际扣款，不重复减已核销的持久化保留。实际账单证明未接入，用户看到余额、赠金优先政策、token usage 或本地估价不构成授权。没有任何代码自动读取用户密钥或支付；实际 dispatch 默认没有 verifyCreditOnly 权威，**0 次 POST**。

测试 46 项包含原 30 项及 16 个新增测试。真实 FFmpeg 合成 MP4/WAV 用于协议字节、真实参考时长、SHA 与音频样本验证；模型响应通过注入的 transport，全部未联网调用模型、未读真实凭据/未花费赠金或其他余额。Google、OpenAI 账户资格及具体模型的生产请求能力仍未知，实际 UI/真实模型生成与最终艺术验收需单独证据。

独立人工核证的 Linux 单次 OpenAI 短导演入口及限制见 [OPENAI-OPERATOR-REVIEW.md](../production/OPENAI-OPERATOR-REVIEW.md)。常规启动仍无远程派发；签名资金事实来自指定独立操作员而非厂商机器签章，没有真实账号/扣赠金验收。其他供应商及模式不启用。
