# AIVORA 该内置什么，创作者需要几个账号

2026-12-25 查阅 Google 一手资料。以下是官方文档与产品建议。本轮没有登录、查私人账单、领取权益、启用计费、上传媒体或调用模型。上一轮 [Flow 实测](../round12/report.md) 只证明当时网页两次生成共扣 10 点，不能推断当前余额、API 使用权或下一次价格。

**建议默认零云账号开工，选择云能力时只配置一个连接。** AIVORA 保存项目与创作记录，执行选区、裁点、代理预演、图层、声音锁定、同时间码比较、撤销和导出。离线有可用本地模型才显示 AI 分析，否则可记录意见、人工试剪，明确标记未分析。外采放在补拍选项里。客服式聊天框、整页嵌入 Flow 都无法独立解决“这封信怎么来的”。

|路径|创作者最少配置|可实现的边界和费用位置|
|---|---|---|
|本地已有片|0 个外部登录、0 个 API Key|剪辑与比对无需 Google。可选本地推理需要实际安装和能力验证。默认不开联网与生成。|
|外部 Flow|浏览器登录 1 个合资格 Google 账号、0 个 Key。基础试用不强制付费会员|[Flow](https://flow.google.com/) 首页右上头像下看余额，项目内也可看账号详情。提示框设置看当前报价。符合条件的订阅者可在 [Google One 活动](https://one.google.com/ai/activity) 核对时间、项目类别、扣点与刷新日。官方列每日 50 点及部分订阅额外月度池，受地区、年龄、功能与高峰限制。以页面实报为准。[使用资格](https://support.google.com/flow/answer/16353333?hl=en) · [点数与活动](https://support.google.com/flow/answer/16526234?hl=en)|
|应用内个人直连|同一个 Google 账号可管理 1 个项目、1 把受限个人 API Key，无需另买 Flow 会员|[AI Studio 项目](https://aistudio.google.com/projects) → [密钥](https://aistudio.google.com/api-keys) → [用量与账单](https://aistudio.google.com/billing)。同一项目可按权限调用不同模型，无需每种能力一把 Key。收费层要关联 Cloud Billing，预付可能需先充值。密钥有效、权限、地区、可用模型、额度与实际回片分别验证。[入门](https://aistudio.google.com/docs/get-started) · [账单](https://aistudio.google.com/docs/billing)|
|团队托管或 Google Cloud 路线|普通成员不持供应商密钥，管理员配置项目、计费、区域、身份与权限|可选团队代理按项目核算。Cloud 生产凭据建议 ADC，按需配置身份。不要将全体共用的长期密钥打包进 Electron。对应 Vertex AI 的资料已转向 Gemini 平台，具体模型须按对应平台验证。[云端认证](https://cloud.google.com/vertex-ai/generative-ai/docs/start/gcp-auth) · [项目与计费账户](https://docs.cloud.google.com/billing/docs/how-to/verify-billing-enabled)|

**会员可能另有开发者权益。** [Google Developer Program 说明](https://developers.google.com/profile/help/benefits?hl=en) 列出 Google AI Pro、Ultra 5x、Ultra 20x 对应每月 10、40、100 美元 Cloud 抵扣。应在 [My Benefits](https://me.developers.google.com/benefits) 核对套餐、领取状态、关联计费账号与有效期。仅看到“Ultra”无法确定档位。符合条件的抵扣可用于 Gemini API，但与 Flow 点数分开。[计费 FAQ](https://developers.google.com/profile/help/faq) 提醒预付方案可能要先有正预付余额，余额归零时抵扣也会暂停。不能承诺零现金调用。本轮未查用户资格。界面分别显示“Flow 点数、API 账单及可用抵扣、本项目授权预算”，过期或无读取权限显示未知，禁止跨池折算。

## 能直接接入的功能及反例

- [Google OAuth 政策](https://developers.google.com/identity/protocols/oauth2/policies) 禁止把 OAuth 授权请求导入开发者可控的嵌入式用户代理。登录走系统浏览器。该政策针对 OAuth，不能推演为禁止所有网页展示。在查阅的官方材料中未找到能嵌入整个 Flow 编辑器、代扣个人网页点数或读取其余额的公开授权接口。不要抓取 Cookie、复用网页会话或将会员头像当成 API 已连接。外采可保存本地任务单，用户选择回片后归到原镜候选，未经允许不外送。
- [Gemini 视频生成文档](https://aistudio.google.com/docs/video) 明确三个 Veo 3.1 Preview 端点包含 Lite 已于 2026-10-22 关闭。Flow 网页仍能选 Lite 是上一轮实测。两条渠道的目录与版本不可直接互抄。官方还指向企业平台的正式模型，不能由此假定个人凭据通用。
- [Omni 官方说明](https://aistudio.google.com/docs/omni) 给出图、视频参考与多轮编辑。一般生成 3–15 整秒，首尾插值 3–10 秒。默认 10 秒，结构化时长优先于正文。按 [价格表](https://aistudio.google.com/docs/pricing#gemini-omni-1.2-flash)，Omni 1.2 Flash 付费层 720p 标准视频输出每秒 5,792 token，每百万 12 美元。4 秒输出约 0.278 美元，漏填时长默认 10 秒约 0.695 美元，另计输入、文字等开销。仅属文档测算，不代表成交、模型适合或授权额度。可用其他合格模型替换。

## 以第 4 镜作产品验收

1. 暂停在 18.40 秒，工程内部固定 18.40–22.40 秒、前后镜、现用版本、被否定版本、整集 SRT 与音轨。逐项标注“保留、删除、可改”。读不到媒体时标注“只见描述”。把旧卡片仅作为本地拒绝证据，从目标尾帧、正向参考、外发视频与引用历史中排除。多轮云端会话若带入旧错误目标，应新建生成请求，继续保留本地讨论。
2. 先本地动作预演。可见纸角 → 指尖压住 → 遮挡抽出 → 纸面可读。若第 3 镜必须提前露角，将其列为新增范围等待批准。无可信目标帧时采用单首帧或经确认的替代尾帧，不伪造已有实体道具。3D 导出的图或片只有在接入端能接收相应输入时才列为可传。
3. R22 建议做无网拦截测试。报价前检查实际输入清单与散列、路由、模型、版本、时长、输出数量、单位与上限。模拟漏填 4 秒、重开变更模型、旧卡片仍在请求、授权预算为零，四项均应零外发。测试模拟单列，不能声明服务已接收。费用未知时保留本地预演，不自动换付费路由。
4. R41 回片只建候选，以原音轨覆盖候选自带声音，整集 SRT 同开同关，两个切点各前后至少半秒及整场同步 A/B。拒绝或撤销后重开，核对五个未动镜头、音轨、SRT 状态与采用 ID。未经真人审查的手指接触、遮挡与因果一律待核。回片看似合理也不能反推服务确实使用了指定参考。
