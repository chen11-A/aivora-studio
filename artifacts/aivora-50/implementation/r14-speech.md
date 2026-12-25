# R14 逐句配音实施与验收记录

- 同段问答由离线导演按原文抽取两条有序对白，提案采纳入库；确认页显示每句演员/音色与逐句合计估价。实际队列使用按句预留、逐句调用及本地 FFmpeg 合并，原单声线 dispatcher 对多句计划仍硬阻断。
- `pnpm exec vitest run src/main/jobs/speech-multi-integration.test.ts`：同段原文→导演→采纳→队列，模拟提供商收到 nova/onyx 各一请求；第二句网络中断后关闭重开并查单不额外 POST；两句都完成后入库前改稿，恢复原稿再重开，使用已有音频合成入库且不重发。
- `pnpm exec vitest run src/main/jobs/speech-repeated-dialogue.test.ts`：异人同句各一次、同人复说两次、否定翻转未批准零 POST。
- `pnpm exec vitest run src/main/media/speech-turn-assembly.test.ts src/renderer/components/ConfirmJobModal.reference.test.tsx`：真实 FFmpeg 逐句顺序与显式抢话重叠、裁点、确认页逐句与估价。
- 成功的逐句文件按 ID 和账本持久化，未知回执不自动重发；各段音频合并后保存解码时钟以用于选中配音后的字幕，手工字幕优先。显式 offset 支持抢话；不要求画面出现画外说话人。
- 未完成：同段自动角色抽取仍依赖规则与唯一匹配；句级来源字符范围及独立用户确认流程未完。云端同步 TTS 已发送但无回执时无法自动查找，只能人工核账；分段中途失败后剩余未发送项需要专门的安全续跑交互。真实服务、真人声线、完整正式出片的字幕逐帧核验尚未执行。真实费用与凭据不可测试，不声明供应商成功或 R14 全部通过。
- 研究：采纳 discovery/round6/report.md 关于异人同句、同人复说、顺序及身份独立的约束；采纳 discovery/round8/report.md 的显式重叠与实际时钟要求。研究样片不是真人或真实供应商验证。
