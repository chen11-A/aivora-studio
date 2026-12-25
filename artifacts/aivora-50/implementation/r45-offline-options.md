# R45 本地镜头方案阶段记录

原始反例为 `assessment-v3.0.0-0a3b29b/creative-replay.cjs` 空站台六句交替对白。原本地方案为六镜；当前增加作者可选的逐句方案和本地合镜候选。合镜只依据相邻短句、明确说话人和连续出处，不合并关键节拍或已知同名歧义；按短句组合计算候选，保留原文顺序、说话人、段落区间和逐句轮次。合镜使用中景与固定镜头作为可编辑候选，不编造人物表演或道具事件；人工审阅才可决定是否采纳。连续同景别有基于实际镜头数量的非阻断提醒，允许有意重复。

局部规则并非 AI、也不证明该版本比六镜更好。真实模型、镜头表演质量、渲染成本和盲评偏好未测。合镜后需要按角色配置声线；多轮配音协议仍受已有供应商和身份门禁约束，未进行真实付费生成。

`npx vitest run src/main/skills/offline-shot-options.test.ts src/main/skills/director-adaptation-gate.test.ts src/main/skills/director-dialogue-turns.test.ts src/main/skills/director-grounding.test.ts src/main/jobs/speech-turn-guard.test.ts src/main/jobs/speech-multi-integration.test.ts src/renderer/features/script/ScriptStage.offline-options.test.tsx`：涵盖原文六句→四镜、逐句出处和顺序、歧义与重复、应用和重开、说话人错误阻断、声线绑定、真实离线导演服务，以及组件入口参数。组件测试不是桌面真实窗口；合镜方案不依赖任何外部模型或付费调用。
