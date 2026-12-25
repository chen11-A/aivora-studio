# R35 分场与重试阶段记录

原始证据：`artifacts/assessment-v3.0.0-0a3b29b/creative-audit.md` 创 3–4。原实证为分场丢失区域和换场依据、第二场失败后两场全部重发。

当前分场路径保留各模型场次的区域、参考与换场字段；拒绝外部返回的跨集场次 ID、未知参考 ID 和未知区域 ID；提示词含本场出现的作者素材、已存上一场末态及标为暂定的上一场模型末态。相同作品、配置、提示和前置候选的成功场在当前进程内缓存，失败重试复用；派发前后核对作品变化并阻止同分集并行。

验证：`pnpm exec vitest run src/main/skills/director-scene-chunks.test.ts src/main/skills/director-service.test.ts src/main/jobs/paid-text-service.test.ts --reporter=dot` 11/11；`pnpm run typecheck` 通过。隔离模拟供应商测试第二场返回空列表，首次两次请求，重试仅第三次请求。

尚未验收：缓存不跨重启，作品任一变化均保守使全部缓存失效；预算预检仍按所有场估算，可能阻止本可负担的部分重试。未完成依赖粒度失效、真实供应商、原审查逐场完整采纳对照，也未验证整集路径的模型返回 ID。不能将 R35 标为通过。

## 追加：跨重启复用与派发中断保护（替代上段中关于进程内缓存和全场预检的描述）

迁移 035 将成功场结果按作品、分集和完整输入摘要写入项目数据库，校验内容摘要；失败后重开只复用匹配的连续成功前缀，预算预检只计剩余场，后续未知场的输入长度按保守上界估算。项目、路由、事实、提示及前态变化会保守使相应缓存失效；依赖粒度仍为整作品。成功完成整集后清除该集缓存，用户下次主动生成不会静默复用。

分场请求发起前持久化尝试标记，成功结果和标记删除在同一事务提交；若进程中断，标记保留并阻止该集自动重发，即使输入变化也不放行，需人工核对。后续复审发现非法回包可能已计费，现仅在账本明确记录未派发且已释放时自动清除标记；其余保留，见下方 036 核对入口。

`pnpm exec vitest run src/main/storage/director-scene-cache.test.ts src/main/skills/director-scene-chunks.test.ts src/main/jobs/paid-text-service.test.ts src/main/skills/director-service.test.ts --reporter=dot`：12/12。模拟第二场失败、关闭重开工程且预算仅够一场时，仅第三次 POST 重试第二场；更改前置作品状态后两场重算。隔离子进程持久化尝试后被强杀，重开后同输入和变更输入均被阻断。真实供应商、响应后落盘前每个真实故障点、独立依赖粒度与人工解除流程仍待验，R35 不标通过。

## 追加：用户核对与非法回包保护

迁移 036 增加中断场次、模型和账本关联、人工核对记录；剧本页显示中断场次、请求摘要、发送状态及账本状态。同集仍在运行时拒绝解除，该动作不自动更改原账本。后续 037/038 已细化未扣费、已扣费和金额未知的不同确认路径，见下文。

HTTP 200 但内容非法、引用不合法及费用未知均保留中断标记，不自动重发；仅账本明确为未派发且预留已释放时自动清除。此阶段隔离测试覆盖非法 HTTP 200、重启拒绝重发、模拟无扣费后三项确认、运行中拒绝和审计落库；后续 037 增加了单独的 UNKNOWN 人工核账流程。

## 追加：037/038 核账与重复收费确认

UNKNOWN 账本必须先由 037 的逐条人工核对流程处理，场次标记本身不能修改或自动核销账本。038 将待核界面和后端接入账本快照：用户分别选择明确未扣费、已扣费或金额未知；后两种须另外同意重新生成可能再次收费。展示原账本状态、估算和核对声明；账本状态/金额/核对记录变化时拒绝旧确认。已知实付金额、人工核对金额与选择不符也拒绝；运行中不可解除。解除仅写独立不可变审计并删除该标记，不自动发送请求、不更改账本。备份恢复保留原作品出处。

`pnpm exec vitest run src/main/storage/director-attempt-review.test.ts src/main/storage/director-scene-cache.test.ts src/main/skills/director-scene-chunks.test.ts src/main/jobs/budget-manual-review.test.ts src/renderer/features/script/DirectorInterruptedPanel.test.tsx src/main/providers/phase2-runtime-and-ipc.test.ts --reporter=dot`：13/13；覆盖未核账阻断、声明 0/37 分、金额未知、再次收费同意、账本变动、运行中阻断、重启、归档恢复和审计不可改。真实供应商账单与桌面完整流程尚未验，R35 不标通过。
