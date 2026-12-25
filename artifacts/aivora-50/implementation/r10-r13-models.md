# R10–R13 专项记录（实施中）

- R10：视觉复核与字幕翻译调用前通过预算账本预留并记录在途；请求已发出而费用不明时保留 unknown。`pnpm exec vitest run src/main/jobs/budgeted-fetch.test.ts src/main/media/visual-continuity-qc.test.ts`，模拟余额为零时两条服务均无 POST。限制：视觉输入成本和不同供应商估价仍须核实，尚未证明所有收费入口统一接入。
- R11：OpenAI 兼容、Gemini、Comfy 图片 URL 在下载前以本机凭据库加密保存；下载 403 后重启数据库，通过 GET 恢复，模拟每种协议生成 POST=1。`pnpm exec vitest run src/main/jobs/job-queue.test.ts -t 'persists an encrypted'`。内联数据落盘失败、其他同步媒体与过期 URL 仍需完善；真实服务商未测。未能证明远端明确失败的派发统一保守保留 unknown。
- R12：队列许可和凭据等待后重验输入；批量抽尾帧后校验暂停与作品变化；失败阻塞下游；切档清理旧方案并用序号拒绝乱序回包。`pnpm exec vitest run src/main/jobs/job-snapshot-consistency.test.ts src/main/jobs/batch-dag.test.ts`。批量真实 UI 竞态、报价和授权变化的完整最终校验仍待验。
- R13：协议或地址变更清除表单凭据，存储层清除旧凭据与通过状态，过期测试回包不得覆盖新配置。`pnpm exec vitest run src/main/storage/global-store.test.ts`。界面自动化完整回归待验。

基线来自 `artifacts/assessment-v3.0.0-0a3b29b/audit-register.csv`、`AIVORA-review.md` B1–B3、`AIVORA-UX-models.md`；未采纳外部研究（尚待整合）。

补充（19:20）：Gemini 与 Comfy Worker 的图片 URL 也已接入保存/恢复；三协议模拟关闭库并重开后均仅 GET 找回、POST=1。Worker URL 仅同源携带令牌，Gemini 复用原有允许域与重定向校验。新增 R20 当前目录与等待后再检查：`pnpm exec vitest run src/main/jobs/locked-model-availability.test.ts`。R22 `pnpm exec vitest run src/main/jobs/worker-capability-preflight.test.ts` 验证未知 Worker 的多参考或参考视频计划在提交前阻断，手动改首帧重新报价；当前尚无第三方 Worker 能力握手机制，不视为 R22 完成。
