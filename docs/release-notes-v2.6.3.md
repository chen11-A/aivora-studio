# AIVORA Studio v2.6.3 发布说明

> 一次性统一修复第 4–6 轮全栈实机 QA 台账全部 11 项问题（`#10`–`#20`）：彻底根治编辑/拖裁/撤销后剪辑台时间轴误判「剪辑仍在保存」永久清空的 P0 缺陷，补齐增量再拆镜防串位与 `第X集` 自动分集解析，统一导出弹窗与多集交付时长口径，并打磨导演提案弹窗、提示条、MCP 实时审计日志、宫格标签与单镜表演单排版（Windows x64 + Linux x64 · Apache-2.0）。

## 核心修复（11 项）

### 1. 剪辑台编辑同步与导演增量拆镜（P0 / P1）
- **根治剪辑台单镜编辑/拖裁/撤销后永久清空时间轴的 P0 缺陷（`#10`）**：
  - `previewTimelineSnapshotKey` 排除 SQLite 易变时间戳（`updatedAt` / `createdAt`）并规范化键序；
  - `useStudioStore` 的 `editShot` / `editAsset` 不再将入参 `shotId` / `assetId` 混入乐观对象，并在持久化队列完成前自动以 SQLite 返回的权威记录回写派生字段（如裁切后重算的 `durationSec`）；
  - `useFinalizedPreviewTimeline` 在刷盘后识别已同步的新快照并自动无缝衔接，拖拉入出点、修改属性与 `Ctrl+Z` 撤销全程保持轨道存活与按钮可用。
- **增量再拆镜在段首新增内容时不再把旧视频 Take 与手修字幕串位（`#11`）**：`shot-matcher.ts` 在 Pass 3 段落跨度匹配前增加位移检测，遇到段首插删导致段落索引整体偏移时自动转入 Pass 4 内容匹配，新镜头绝不抢占旧镜头的成片 Take 或手修字幕，同时保留旧工程原位重写唯一 `sourceSpan` 继承能力。
- **识别 `第1集 / 第2集`（含空格变体）自动分集，不再把集标题误拆为镜头（`#12`）**：同步更新 `screenwriter-outline.ts`、`outline-boundary.ts`、`director-service.ts`、`director-grounding.ts` 与 `cast-extractor.ts` 的分集/分场标题规则，正确按集拆分且永不生成标题空镜。

### 2. 导出时长、交付口径、配置校验与错误清洗（P2）
- **导出弹窗与多集交付页统一展示最终成片时长（`#13`）**：新增共享 `estimateEpisodeNominalDurationSec` 扣减叠化重叠时长，并在 `ExportModal` 与 `DeliveryStage` 打开时同步拉取 `getEpisodePreviewTimeline` 的最终成片时长（含叠化重叠与配音延展定格），与剪辑台和 MP4 导出结果 100% 一致。
- **厂家配置与归档导入错误不再暴露 Electron 底层英文前缀（`#16`）**：`useStudioStore` 统一通过 `cleanIpcError` 清洗 `Error invoking remote method` 前缀，提示条与弹窗均呈现干净中文原因。
- **切换创作模板严格校验模板 ID 合法性（`#17`）**：`SKILLS_SET_ACTIVE` IPC 处理器在写入 `.aivora/active-skills.json` 前对照 `SkillMdRegistry.listSkills()` 校验 `screenplaySkillId` / `storyboardSkillId`，拒绝不存在的非法模板 ID。

### 3. 界面排版、实时反馈与细节打磨（P2 / P3）
- **导演提案弹窗长列表场次卡片不再垂直挤压裁剪（`#14`）**：为 `DirectorProposalModal` 场次卡片容器补充 `shrink-0`，多场次提案完整滚览不裁切。
- **全局 Toast 提示条抬升至底栏上方（`#15`）**：`StudioShell` 提示条由 `bottom-4` 调整为 `bottom-10`，与 `28px` 底部状态栏零重叠。
- **宫格标签去重与叠化镜头角标避让（`#18`）**：`selectSameSceneGridTargets` 剥离镜头标题已有「镜 XX ·」前缀避免重排后出现双镜号，`buildGridKeyframePrompt` 消除末尾双句号 `。。`；`EditorTimelineTracks` 为叠化镜头的右侧角标自动预留重叠区右边距，防止 `⚡扫风` 等角标被下一镜压盖。
- **MCP 控制弹窗审计日志实时自动刷新（`#19`）**：`McpControlModal` 在打开且服务运行期间自动每 1.5 秒轮询状态并订阅外部变更事件，外部 Agent 调用工具无需手动点击刷新即可实时上屏。
- **单镜表演单窄栏防折行与防截断（`#20`）**：`ShotPerformanceSheetFields` 的「+ 加一拍」按钮增加 `whitespace-nowrap shrink-0` 防止竖排折行，`ShotPerformanceSheetBox` 顶栏改为自适应换行并完整保留「单镜表演单」标题。

## 校验与安装说明
- 下载后请对照同发布页 `SHA256SUMS.txt` 核对安装包完整性。
- 完全向下兼容 `v2.0`–`v2.6.2` 工程数据库，无破坏性数据变更。
