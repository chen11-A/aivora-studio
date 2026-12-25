# R19–R24 模型、供应商及任务记录

- R19：ChatGPT 登录读取 OAuth 账号当前可见模型，空白剧本路由补第一项，保留已有手选。已有账号可在模型中心刷新目录；切账号/退出及并发刷新使用序号和 token 一致性防迟到结果写回。Responses 按官方契约 stream=true、store=false，要求 response.completed；中断、失败及额度错误不会当成功。`pnpm exec vitest run src/main/auth/chatgpt-stream-contract.test.ts src/main/auth/gpt-login-vault.test.ts`；来源 [OpenAI 模型目录与推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)。真实账号、权限、余额未测试。授权模型目录能力字段与所有能力路由尚未统一，R19 不能标全通过。
- R20：当前目录无旧模型时计划阻断、等待后再检查模型与凭据；`pnpm exec vitest run src/main/jobs/locked-model-availability.test.ts`。账号显示目录和用户自定义供应商目录各有来源；仅校验已保存目录，不代表真实供应商允许实际调用。
- R21：Fish `/v1/tts` Bearer/model/reference_id 和 ElevenLabs `/v1/text-to-speech/{voice_id}` xi-api-key/model_id 单句、逐句走各自适配器，CosyVoice 未验证部署前阻断。口型 Worker 与 Comfy 扩展分别按 `/v1/lipsync` 与 `/aivora/lipsync` 发送；拒绝异源地址携带令牌。`pnpm exec vitest run src/main/jobs/dedicated-tts-contract.test.ts src/main/providers/lipsync-contract.test.ts`。参考 [Fish](https://docs.fish.audio/features/text-to-speech)、[ElevenLabs](https://elevenlabs.io/docs/api-reference/text-to-speech/convert)。本地捆绑 Worker 没有口型路由，扩展部署能力和实际音色尚未实测。
- R22：连接测试可读取版本化 Worker 能力声明，按地址、凭据和模型隔离并短期失效；未知或声明变化的多参考/运镜视频发送前阻断，用户可明确改选首帧并重新确认。`pnpm exec vitest run src/main/jobs/worker-capability-preflight.test.ts`。模拟扩展 Worker 只证请求包含参考字段；服务声明不证明工作流实际使用，真实扩展 Worker/GPU 尚未验证。
- R23：主进程一次性计划锁定源图摘要、真实模型/供应商和估价，确认 UI 展示后才提交；源图或配置变化重新确认，执行中源图变化时保存为可见旧源图候选，不替换当前空间。`pnpm exec vitest run src/main/media/spatial-world-generator.test.ts src/renderer/features/spatial-stage/SpatialWorldCloudPanel.test.tsx`；原始 `space-replay.cjs` 的输出显示深度为 null、原空间模式保留。均为模拟供应商，非真实服务成功。
- R24：供应商总量和能力并发双层限制，队首取消后安全放行；已发送请求取消传播到本地 HTTP，远端状态未知时保留账本，未附账单的成功区分估算。`pnpm exec vitest run src/main/jobs/provider-rate-limiter-mixed.test.ts src/main/jobs/job-cancel-transport.test.ts src/main/ipc/register-budget-ipc.test.ts`。目前没有标准化供应商远端取消；口型、换声和蒙版直连已统一并发；实际发票/跨进程外部服务额度未测。

R24 补充：口型、视频换声、蒙版重绘共用供应商及能力槽；等槽后核验凭证、模型、媒体哈希、镜头和路由。派发前失败释放预扣，发出后结果未确定记 UNKNOWN。`pnpm exec vitest run src/main/jobs/direct-paid-slot.test.ts src/main/ipc/register-budget-ipc.test.ts src/main/jobs/provider-rate-limiter-mixed.test.ts`：3 文件 7 项通过；`pnpm typecheck` 与涉及文件 ESLint 通过。定向测试包含等待期间原路径文件替换。真实供应商远端取消及账单核对仍待验。

直接付费结果防漂移补充：蒙版重绘、口型及换声在来源变动时保存未选中候选；换声提音和合成使用同一经哈希校验的临时视频。`pnpm exec vitest run src/main/ipc/inpaint-stale-result.test.ts src/main/jobs/direct-paid-slot.test.ts`：2 项通过，其中实际 IPC 蒙版请求延迟返回时替换同路径来源，断言原首帧仍选中且结果为候选。口型与换声延迟响应隔离实测见下；真实供应商未调用。

R21/R24 再验：隔离工程走真实 IPC，使用真实 FFmpeg 生成视频及音频，口型和换声请求发出后替换原路径视频，结果均为未选中候选；STS 提音与合成使用同一来源快照。ElevenLabs 换声请求现发送所选模型，缺目标角色或音色发前阻断；Seed-VC 请求包含所选模型和参考音频，其 Worker 是否实际消费字段仍待验证。`pnpm exec vitest run src/main/ipc/dialogue-paid-stale-result.test.ts src/main/ipc/inpaint-stale-result.test.ts src/main/media/v3-roadmap.test.ts src/main/jobs/dedicated-tts-contract.test.ts src/main/providers/lipsync-contract.test.ts`：5 文件 19 项通过；均为隔离模拟服务，没有真实供应商计费。

R19 令牌刷新竞态：先固化四个失败用例，ChatGPT/Grok 刷新中退出后，无论远端成功或失败均不得恢复或改写已退出会话；现在写回前比较持久会话。`pnpm exec vitest run src/main/auth/chatgpt-stream-contract.test.ts src/main/auth/gpt-login-vault.test.ts` 11 项通过。

R21 Seed-VC 发前握手：AIVORA 自定义扩展要求 GET /health 返回 `aivora_sts_capabilities: {version:"aivora-sts-capabilities-v1",models:[{id,endpoint:"/v1/voice-swap",inputs:["model_id","source_wav_base64","ref_wav_base64"]}]}`；普通 health、缺字段及不匹配模型均阻断 POST，端点、密钥、模型变化或五分钟过期失效。旧第三方 Worker 不保证支持此扩展；即便有声明也只表明其自报能力，不能视作推理消费实证。`pnpm exec vitest run src/main/providers/seed-vc-capabilities.test.ts src/main/ipc/dialogue-paid-stale-result.test.ts src/main/auth/chatgpt-stream-contract.test.ts src/main/auth/gpt-login-vault.test.ts` 4 文件 16 项通过，typecheck 和相关 ESLint 通过；未访问真实供应商。

round13 后续离线核验：模型中心 Gemini 一键套用先展示七项旧/新路由和保留项可能计费，四项目标找不到模型时停用；只有二次确认且配置未变才应用。截图级 UI 测试覆盖旧退役视频停用、保留项展示、确认前地址变更拒绝。目录匹配并非服务验证。

R22/R48 空间参考：隔离工程先复现仅剩烘焙首帧时机位改动仍产生一次模拟 POST；修复后选用旧 3D 垫图阻断，计划、确认及排队派发复核旧首帧/尾帧/参考视频；有 Worker 参考能力自述也不能绕过，模拟 POST 为零，不静默丢弃引用。`pnpm exec vitest run src/main/jobs/spatial-reference-stale.test.ts src/main/media/spatial-3d-stage.test.ts src/main/storage/project-store.test.ts src/renderer/features/models/ModelCenterModal.auto-route.test.tsx src/renderer/features/storyboard/ShotActionPolishBox.feedback.test.tsx src/main/skills/shot-feedback-ai.test.ts`：6 文件 16 项通过；涉及文件 ESLint 通过。实际第三方 Worker 对参考的消费仍待真实验证。

镜头反馈：剪辑记录可在分镜显式选入，旧版提示复核；用户看到将发送的本镜/前后镜文字、模型、端点及未知费用后自主确认，不发送媒体；发送前复核上下文及连接，服务失败不会伪装本地规则为 AI。导演服务模拟网络测试验证文本内容与修改邻镜后零 POST；真实账号未调用。浏览器预览不冒充真实 AI。提案和批准尚未持久化，真实视频未传入且模型不能看到视频。

镜头意见 031/033：成功回复按轮保存原始 AI 内容、批准上下文、模型连接、所选剪辑意见和账本 ID；用户选择历史后预览完整内容并明确发送下一轮。采纳时主进程检查上下文，在同一事务写镜头和采纳记录。模拟故障验证写入事务回滚；重新打开工程可见两轮和采纳。请求在发前记录，已发送后的失败保留未知并阻止相同请求自动重发；用户二次声明向供应商核对未扣费后才解除本地阻止，原预算未知项不自动核销。选版与前后镜工程摘要覆盖字卡配置、字幕轨状态及媒体身份；实际同路径字节与已有摘要不符发前拒绝。`pnpm exec vitest run src/main/skills/shot-feedback-conversation.test.ts src/main/skills/shot-feedback-ai.test.ts src/renderer/features/storyboard/ShotActionPolishBox.feedback.test.tsx src/main/jobs/paid-text-service.test.ts src/main/ipc/register-budget-ipc.test.ts`：5 文件 8 项通过；typecheck 和涉及文件 ESLint 通过。真实服务未调用，视频画面和导出字幕文件未读取。

冻结版 Electron 补验（main SHA256 968B8E4C7528E3B602FDD89613E16843118C4B4B10E732288D87F94D1FC85FF3）：`node artifacts/aivora-50/implementation/feedback-desktop-968-c/replay.cjs` 使用隔离 ZIP、独立 workspace/profile、127.0.0.1 假文本服务；两轮经用户界面主动确认，重启可见真实模拟回复与关联意见；第三次模拟连接中断，重启相同请求未有第 4 次 POST，状态为 unknown；A/B 两个选版 ID 与 SHA 均在上下文中正确区分，字幕轨显示无配置条目。结果为 feedback-desktop-968-c/result.json，截图为 history-after-reopen.png 与 unknown-after-reopen.png。无真实账号/付费调用。A715 冻结版空间再烘焙验证见 spatial-rebake-a715/result.json（两版首帧和参考视频 SHA 均变化，旧路径字节替换后零 POST，正常图生 1 次 loopback 正控）。

反馈补验：真实 AI 回答缺少必需字段（如 `{}`）时明确失败，不再用当前镜头默认值伪造 AI 提案；保留通用旧精修的兼容行为。已确认请求排队等待文本槽时替换选中画面同路径字节，会按实际 SHA 阻断且零 POST。`pnpm exec vitest run src/main/skills/shot-feedback-ai.test.ts src/main/skills/shot-feedback-conversation.test.ts` 2 文件 3 项通过。
