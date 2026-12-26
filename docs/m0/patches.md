# M0 交接补丁核对清单

**范围与结论**　以本机 RC3 `1c7d69ed841cab8a7a8984711a0b5aa11d4abf8b` 为参照，四个目录共 49 份补丁文件、377 个补丁文件段、189 个去重路径。未发现应将其中某份整包重新应用的明确证据。存在重叠、历史版与新版不同写法，不能宣称所有功能等效或已验收。此清单只核交接补丁，另有分支核查清单。

四组来源分别为 p0（36）、dev（5）、feedback（4）和 ind（4）。路径相对原交接目录。过滤依赖、构建目录、工作区素材、账号与用户配置。两份 R07.patch 内容一致。

## 读表方式

每份补丁按路径逐一提取新增行，去除空白、逗号及分号等排版差异后，取长 10 字符及以上的行进行同路径查找。对未直接匹配的项，回看历史文件和现在的实现。分类只描述静态定位，不证明删除操作、短行、调用链、行为或测试结果等价。

- A 共 20 份，筛选出的新增行在 RC3 同路径可定位。
- B 共 16 份，部分内容已演进，各文件相应新增行可在 RC3 同路径历史版本定位。不同文件未必来自同一提交。
- C 共 13 份，存在改写、拆分或路径迁移，需要保留上下文，复核以下处置依据。

## 清单

| 补丁路径 | 文件段 | 定位 | 参照及处理意见 |
|---|---:|---|---|
| p0/account-30b0f12/R20.patch | 2 | A | 70bf6b9，换模型队列复核 |
| p0/account-30b0f12/R23.patch | 12 | C | ab0c755，排队时空间状态及旧候选保护。见下文 |
| p0/account-30b0f12/R31.patch | 2 | A | 858f3ce，字幕键控 |
| p0/account-30b0f12/R34.patch | 2 | A | 70bf6b9，草稿计费显示 |
| p0/candidate-review/artifacts/candidate/0001-fix-ipc-keep-five-shot-tool-results-as-unselected-ca.patch | 2 | B | ffdb97f，历史 IPC 结果进入候选，后有合并 |
| p0/contact-mirror/mirror.patch | 1 | B | 34c6a4a，已扩展为独立手部方向控制 |
| p0/contact-mirror/page-contact.patch | 4 | A | e73e065，指尖接触 |
| p0/contact-preview/contact-preview.patch | 4 | C | 86f6844、87b70cb，后续增加已翻开、方向、实帧参数 |
| p0/coord-3d/binding-mode.patch | 2 | A | 空间绑定与 3D，后续 72c29bc |
| p0/coord-3d/return-help.patch | 1 | A | 827dcff，确认页提示 |
| p0/coord-3d/spatial-route.patch | 4 | A | 1032c84，空间参考路由 |
| p0/flow-repair/r07-87b70cb-4wpx8/R07.patch | 3 | C | 与 task-ledger/R07 相同。EditorStage.tsx:226 与 R07-cut 都已可定位 |
| p0/listen-2e03e67/R17-listening.patch | 12 | A | 743c334，试听证据绑定 |
| p0/media-87b70cb/3D-02-03.patch | 2 | C | 72c29bc，扩展到未选中的候选，见下文 |
| p0/next/r10-30/evidence/v3-media-budget.patch | 2 | B | 9b3eec2 与 5250655，保留新临发预算拦截 |
| p0/next/r16-30/R16.patch | 4 | B | 03fb1b4，身份校验拆至 director-character-validation.ts |
| p0/next/review-adopt/evidence/candidate-adoption.patch | 9 | A | e0f764b，候选否决与采用入口 |
| p0/next/stale-seam/stale-seam.patch | 4 | A | 16325a2，接缝旧来源保护 |
| p0/next/topbar-30/topbar.patch | 1 | B | bf3f87c 后定位于 styles/components.css:11–33 |
| p0/return-1e2ed15/FlowReturn.patch | 12 | B | 571a9e5、86f6844，后续增加锁前缀和双帧 |
| p0/speech-30b0f12/R14.patch | 4 | C | 766b0c8 与 70bf6b9。原队列部分改由计划扩展和漂移检查承担 |
| p0/speech-30b0f12/R17.patch | 2 | B | 743c334 前的旧提示。现有逐镜签核更完整 |
| p0/speech-30b0f12/R21.patch | 1 | A | 70bf6b9，两条专用声线队列的回归用例 |
| p0/speech-30b0f12/R44.patch | 1 | A | 943f048，媒体依赖说明 |
| p0/speech-30b0f12/R56.patch | 4 | A | 858f3ce，运动授权 |
| p0/task-ledger/FlowHandoff.patch | 1 | C | 6c2f599，测试断言已改为等效反顺序 |
| p0/task-ledger/R01-R58.patch | 3 | A | af75641，写锁 |
| p0/task-ledger/R02-R03-tests.patch | 1 | A | d8bf55c，副本及备份断点用例 |
| p0/task-ledger/R07-cut.patch | 4 | A | e609517，预热节点连续性 |
| p0/task-ledger/R07.patch | 3 | C | EditorStage.tsx:226 调 playback.stepFrames，已附加 clearSelection |
| p0/v6/commits/0001-feat-bind-a-consented-video-contact-sheet-to-directo.patch | 16 | B | 26c13d5，a8b27ed 后继续演进 |
| p0/v6/commits/0002-feat-carry-contact-motion-and-two-frame-anchors-into.patch | 14 | B | d5f61eb，97c1597 后继续演进 |
| p0/v6/tail/evidence/locked-tail-video.patch | 2 | C | 现有锁尾处理已在 file 限制上追加视频格式限制 |
| p0/v6/vision/vision-after-3DEC2042.patch | 2 | A | 指向后续正式 26c13d5 |
| p0/v6/vision/vision-final.patch | 14 | C | 26c13d5、a8b27ed、1c7d69e，返修附图和圈注上下文共存 |
| p0/v6/vision/vision.patch | 14 | C | 旧草案，采用正式 vision-final 及后续 |
| dev/native08/NativePack.patch | 6 | C | d593cc3，确认包现采用 compileSpatialBlockingPromptLine 的扩展参数 |
| dev/next/R12.patch | 10 | B | 现有空间首图保护及重编校验 |
| dev/next/R38-repeat.patch | 8 | B | 051ceab，重复确认 |
| dev/next/R38.patch | 10 | B | d0972fd，过期表演单及选镜放行。后续源文件演进 |
| dev/r09/R09.patch | 5 | B | 18baeec、f41bc89，拆镜撤销保护 |
| feedback/3d-04/hand-entry.patch | 1 | B | 17dee55，后续手纸方向分离 |
| feedback/d-paper/paper-ink-72c29bc.patch | 7 | C | 827dcff 受保护版本优先，勿覆盖 |
| feedback/ink8/ink8.patch | 4 | A | c802bf8，双遮挡与镜内留读 |
| feedback/seam/0001-feat-storyboard-preview-and-append-verified-seam-act.patch | 3 | A | 355170f，可撤销接缝动作预览 |
| ind/2e03e67-72c29bc.patch | 119 | B | 汇总差异，2e03e67 与 72c29bc 均在历史中 |
| ind/72c29bc-827dcff.patch | 8 | B | 汇总差异，72c29bc 与 827dcff 均在历史中 |
| ind/remote.patch | 21 | C | 547cd0a 对应移植 55c91b5、1c7d69e。路径变化详见下文 |
| ind/safe.patch | 4 | A | 943f048 增量。不得以旧测试覆盖后续 R23 调度逻辑 |

## 关键交接与差异

1. **R23 旧草稿与候选。** 旧补丁在 SceneSpatialWorldModal.tsx 的保存处合并资产候选。RC3 已在 `src/main/storage/media-import.ts:96–114` 以数据库记录合并 incoming 与 saved 候选。生成端额外保护已存在的 worldAssetPath，并在排队后复核世界、源图、模型和过期时间。不要把旧版界面分支覆盖到这里。
2. **R14 计划及恢复。** 原补丁直接改 job-queue。RC3 在性能合同扩展构建计划，`src/main/jobs/plan-drift.ts:120` 比对锁定的对白轮次，`job-queue.ts:231、486` 分别调用多句派发和恢复。旧提交的额外函数调用可能重复计算。
3. **3D 与 V6。** 旧 3D-02/03 只看当前选中视频，72c29bc 增加候选与实帧校准，`ContactFrameComparison.tsx:56–76` 按镜头、版本及裁切等限定会话。手部入画和抽出方向独立。锁尾视频现有限制协议及格式，勿去掉新增格式约束。原始拼图功能需与 1c7d69e 圈注上下文共存。
4. **纸面叠字。** V7 的早期 patch 不能覆盖 827dcff 和 c802bf8。新版复核候选来源、前缀、保护范围和输出摘要。早期证据不能证明 V8 的遮挡、可读、撤销或保声已通过。
5. **旧 remote.patch 的两个文件名。** `src/renderer/components/StoryFactsPanel.tsx` 和 `src/renderer/features/editor/ShotFeedbackPanel.tsx` 在 RC3 不存在。角色状态在 `src/renderer/features/script/StoryFactSelection.tsx:19、391` 和 `src/main/storage/story-fact-projection.ts:77`，圈注在 `src/renderer/components/RoundtripTools.tsx:374` 与 `FrameAnnotationCanvas.tsx:157`。旧字段与新状态模型并不完全相同，禁止只根据文件名补回旧组件。
6. **交接边界。** 单镜转交、首尾帧、锁定视频和候选、重复批准、上游来源等已可定位到多个历史提交，未确认每条运行时分支。新一轮仅统一冻结版本后验收，不以旧包或历史日志代替。

