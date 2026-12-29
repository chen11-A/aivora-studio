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
