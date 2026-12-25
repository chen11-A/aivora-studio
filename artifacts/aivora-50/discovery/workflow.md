# 创作者工作流：独立证据与实验建议

检索日期：2026-12-25；基线：`0a3b29bf13564d0369155055c263057e5e5a2f9e`。问题编号来自用户指定的磁盘审计表，该表不在基线提交中；模块路径通过 `git ls-tree`/`git show` 对基线核对。以下“官方声明”是文档所述，未经账号操作、生成或成片验证；各验收阈值均为本研究建议，不是竞品实测数据。没有上传素材、登录账号、购买或消费额度。

## 发现与选择

1. **局部返工先做候选和范围，再做自动生成**（R32、R09、R12；任务：只把一镜中人物换装，其他镜保留）。Runway 官方 [Edit Studio](https://help.runwayml.com/hc/en-us/articles/51683104370451-Creating-with-Edit-Studio) 描述选定视频范围、选择能看清目标的关键帧、生成关键帧后对比、保留原视频及迭代版本，并称只对所选部分计费；这是产品声明，不保证不影响其他像素。基线关联 `src/renderer/features/storyboard/StoryboardTakeFilmstrip.tsx`、`TakeCompareModal.tsx`、`src/main/storage/shot-mutations.ts` 与 `src/main/jobs/budget-ledger.ts`。建议：把目标镜、时间范围、源版本、保留约束与预算组成显式提案；默认新增候选，审前审后对比，提交前再次校验输入和报价。**实验**：五镜素材仅更换第 3 镜衣服，统计实际变更镜 ID、候选源版本和撤销结果。**门槛**：非目标四镜数据及素材引用逐项不变；未确认零写入；撤销后项目序列化状态与操作前一致；若供应商不能保证范围，明确提示重新生成范围。**采用**：直接减少误改及费用；暂缓承诺逐像素不变。

2. **文本剪辑和自然语言编辑必须区分语义覆盖**（R46、R07、R08、R40；任务：同组素材说“删除第二人停顿，保留反应镜头”）。Adobe [Text-Based Editing](https://helpx.adobe.com/premiere/desktop/edit-projects/edit-video-using-text-based-editing/overview-of-text-based-editing.html) 官方说明转录含时间码、文本操作联动时间线，明确仅有对白的视频可转录且清晰音频较佳；它不能证明无对白画面可被语义理解。基线 `src/renderer/features/editor/EditorTimeline.tsx`、`src/main/media/episode-timeline-plan.ts`、`src/shared/episode-subtitle-track.ts`。建议先提供时间码文本选段映射至镜头/轨道的可撤销提案，单独标明无声画面与自动识别不确定范围；不自动扩大到全片。**实验**：同一组素材含 A/B 对白、无对白反应镜、背景噪声；要求去第二人指定停顿并保留反应镜，比较原始素材与提案。**门槛**：目标区间定位误差≤1帧（参考人工标注），未触及反应镜；含不确定项必须人工确认；撤销恢复全部轨道；转录失效时仍可手动按时码编辑。**采用**：本地提案优先；暂缓声称任意自然语言全自动视频理解。该实验门槛是目标，当前尚未运行。

3. **首尾帧、参考图、运镜参考是不同能力**（R22、R23、R37、R48；任务：从玉佩特写转到交接，运镜预演）。Runway [Seedance 2.6 指南](https://help.runwayml.com/hc/en-us/articles/58708917159315-Creating-videos-with-Seedance-2-6) 描述首尾帧模式可与参考同时使用，并称参考视频按秒另外计费；其 [Gemini Omni Flash 指南](https://help.runwayml.com/hc/en-us/articles/53031657806611-Creating-with-Gemini-Omni-Flash) 区分首帧直接用作输出第一帧与参考图仅引导外观。此为各产品/账号上的官方描述，不能推断 AIVORA 接口一定支持。基线 `src/main/providers/cinematic-prompt-builder.ts`、`src/main/providers/video-task-runtime.ts`、`src/renderer/features/spatial-stage/SpatialStageCanvas.tsx`。建议能力目录逐项标记首帧、末帧、多图、视频/运镜参考及是否收费，真实请求预览列角色、顺序、哈希和费用；不支持必需项则阻止提交或由作者显式降级。**实验**：使用可区分的红方首帧、蓝方末帧和玉佩参考，捕获脱敏模拟请求；同测不支持末帧的适配器。**门槛**：每个要求输入均出现在正确字段；不支持时零远程提交；不允许静默丢弃；成片首末帧匹配由人工盲审记录，暂不设成功率承诺。**采用**契约与可见性；**暂缓**声称三维参考等于真实三维运镜。Runway [3D 指南](https://help.runwayml.com/hc/en-us/articles/57074952895635-Using-3D-models-in-Runway) 说明模型拍摄为静态参考图，带骨骼及动画模型不能上传，是重要反例。

4. **道具/角色状态要记录事件及来源，而不是仅保存参考图**（R06、R16、R35、R36；任务：跨集玉佩及左右手交接）。基线关联 `src/shared/continuity-validator.ts`、`src/shared/continuity-directives.ts`、`src/main/skills/continuity-supervisor.ts` 与 `src/main/storage/shot-mutations.ts`。官方 [Gen-4 References](https://help.runwayml.com/hc/en-us/articles/40042718905875-Creating-with-Gen-4-Image-References) 声称多图可引导人物、物件与场景，且临时上传默认不跨新会话；这不证明能自动守住跨集因果。建议事实表将物件 ID、持有人 ID、左右手、发生时间/镜头、来源和作者确认分开记录；引用图用于外观，事实冲突单独显示。**实验**：第 1 集甲左手持玉佩，交乙右手；第 2 集乙左手持玉佩，中间没有换手事件，先阻止标记为已核对，再补明确换手事件。**门槛**：三种矛盾（持有人、左右手、对象同名异类型）均被指出，且未记录交接不能静默更正；显式批准事件后重跑无误报。**采用**最小事实事件；**暂缓**自动推断屏外发生的交接。

5. **版本审片需要明确时间基准与版本身份**（R07、R17、R32、R40、R41；任务：审片者说“这句后两帧切反应”）。Adobe [Frame.io 面板](https://helpx.adobe.com/tw/premiere/desktop/collaborate-with-others/share-for-review-using-frame-io/about-frameio.html) 官方文档更新 2026-12-15，称版本管理和评论与时间线标记同步；V4 与 Legacy 账户/版本有区别。这说明时间码评论是成熟设计，但并未证明跨版本漂移自动解决。基线 `src/main/media/episode-timeline-plan.ts` 的正式时间线计划含原始/成片起止与转场折减，`src/renderer/features/storyboard/TakeCompareModal.tsx` 可作为对比入口。建议批注绑定项目、集、导出版本、正式时间码、镜头及素材版本，旧批注转至新版时显示需要复核。**实验**：已有批注后裁短前镜并更换当前镜版本；分别打开旧版与新版。**门槛**：旧版批注回到原帧误差≤1帧；新版不假称已定位，人工确认映射后保存；成片音源/字幕随重新签核。**采用**本地批注身份模型；**暂缓**云端多人协作作为独立新范围。

6. **离线恢复应先找素材再允许安全操作**（R02、R05、R26、R47；任务：离线回访和迁移磁盘）。Adobe [Relink offline clips](https://helpx.adobe.com/premiere/desktop/organize-media/ingest-proxy-workflow/relink-offline-clips.html) 说明外部移动、改名或删除会导致离线，界面提供原名/工程名，定位一个后可按原目录结构尝试批量重连；这不证明文件内容一致。基线 `src/main/storage/project-reader.ts`、`src/main/storage/project-archive.ts`、`src/main/storage/project-scanner.ts`。建议缺失项保留占位与最后工作位置，重连预览路径和内容校验；引用集不完整时禁止清理。**实验**：复制隔离练习工程，移动一组素材，放入同名异内容文件，再尝试重连。**门槛**：不误认同名异内容；对有效引用零删除；找到正确文件后工程各镜恢复原有引用；离线下允许查看已有元数据且不虚报导出成功。**采用**；批量自动重连要以校验为前提。

## 创作者的一手经验及边界

- 韩国内容振兴院对《The Wrong Visitor》创作者的[访谈](https://welcon.kocca.kr/cmm/fms/pdf/19Interview_Broadcasting_MooAm_%EB%AF%B8%EB%A6%AC%EB%B3%B4%EA%B8%B0?atchFileId=FILE_a7d80497-1f0c-4f24-bccd-fe9ef02fe9b1&fileSn=1&preview=Y#page=5) 转述团队称八天完成，导演强调最终创作决定由人作出。该自述是单例，不是可复现工时基准；片内效果本轮未观看核验。
- 《A Dignified Death》导演 Alejandro Díaz [访谈](https://nycinfest.com/alejandro-diaz-a-dignified-death-una-muerte-digna) 回顾 2025 年制作时写实镜头的调度、机位与表演难以控制；他描述的是当时经历，不能直接当作当今模型失效率。
- 《I Thought of You Again》[创作者活动报道](https://cineuropa.org/en/newsdetail/481319) 2025-07-16 记录导演需选版本、人物情绪与一致性困难。来源为创作者访谈的新闻转述；不能把其经验外推为某模型今日性能。

上述案例与产品文档互为限制：官方说明可输入、可操作，不证明成片的连续性或文本意义正确；创作者自述有实践价值，但没有同题控制组。对所有推荐优先用固定素材、逐字段模拟提交和人工盲审记录做对照。未登录各服务、未生成样片、未实际使用竞品 UI、未测试版本迁移。
