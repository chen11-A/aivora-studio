# R36 连戏阶段记录

原始证据：`artifacts/assessment-v3.0.0-0a3b29b/creative-audit.md` 创 3，及 `discovery/round2/baseline-replay.json`。原规则对隔镜、错误交接双方、换手存在漏检。

当前规则记录上一个明确道具观察，不因空镜覆盖；道具持有人或身体左右手变化须匹配道具名、双方、已知手别及明确剧情依据。缺状态返回 unknown；跨场保留原有比较但时序和分支未建模，标记待核。提案界面明确跨场、同名实体、实际画面及角色知情/误信/谎言仍需核验。该规则只处理已有结构化输入，不声称从画面识别。

`pnpm exec vitest run src/shared/prop-continuity.test.ts src/main/skills/director-f01-f02.test.ts src/main/skills/director-apply-isolation.test.ts src/renderer/features/editor/v263-editor-ux.test.tsx --reporter=dot`：23/23 通过；包括空镜跳变、错误交接、错手、反打、正确交接归还、显式换手、跨场待核及未知知识。`pnpm run typecheck` 通过。

未完成：跨集带出处和版本的事实存储、稳定角色与道具 ID、作者确认事件、故事时间/分支及知情与错误信念建模，未做真实画面识别。不得把 R36 标记通过。

## 追加：跨集手工事实与生成前检查

迁移 032 增加带作品、分支、故事顺序、分集/镜头出处、来源摘要和作者事件的事实记录；迁移 034 增加显式镜头事实基线绑定。实际入口为作品菜单「作品事实与连戏」：可录入持有、交接/归还/换手、未知、世界事实及角色所信；修订保留旧版本。类型化 ID 校验属于当前作品，来源文本和关联素材变更后自动标为待核。不同分支独立投影，不自动推断梦境和现实互通。原文摘录只验证逐字存在，不声称语义成立。

AI 拆镜界面默认不发送作品事实；作者可逐项预览、勾选发送，提交前复核来源，未勾选项不进入请求。镜头事实基线由作者预览事件顺序之前的记录并确认绑定；生成计划在本地比较明确道具入态，未知直接提示，明确冲突或基线变更阻断；批准后、排队限流结束和派发前再次比较。未绑定时标未知，检查不会自动将整库事实外发。单镜和批量确认均显示覆盖限制。

验证：`pnpm exec vitest run src/renderer/features/script/StoryFactSelection.test.tsx src/main/jobs/story-fact-plan-guard.test.ts src/main/storage/story-facts.test.ts src/main/skills/director-scene-chunks.test.ts src/main/providers/phase2-runtime-and-ipc.test.ts --reporter=dot`：10/10；涵盖两集六条状态、错双方、错手、空白/未知、归还、分支隔离、世界事实与角色错误信念、版本修订、重开、归档恢复；已勾选和未勾选事实外发范围；模型限流排队时修订事实后 0 POST 且预算释放。`pnpm exec vitest run src/main/jobs/batch-plan-performance.test.ts src/main/jobs/job-queue.test.ts src/main/jobs/story-fact-plan-guard.test.ts --reporter=dot`：13/13，未绑定事实的 200 镜计划中位 278.3 ms，工作区打开 1 次。

边界：角色发言、真实知识和故意说谎尚无可验证的独立语义事件，界面明确未自动核验；跨分支/回忆的因果不自动合并，人工声明事实的真假不由代码证明。绑定大量事实后的批量性能未测，真实供应商、桌面端完整工作流和实际视频内容未验；R36/H03 仍不得标为通过。

追加性能：200 镜均绑定空分支基线时一次计划 287.8 ms、工作区打开 1 次；普通 200 镜三次中位 274.7 ms。该测试不代表包含大量事实事件时的性能。绑定事实检查复用批量工作区快照，派发前仍重新读取。
