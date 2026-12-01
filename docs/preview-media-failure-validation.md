# 三镜预览的缺失/损坏素材回归

2026-12-01；起始本地与远端最新 HEAD 为 `30c9dd8d507ac89d808005fb014eda16efb37116`，分支 `fix/preview-finalized-timeline`；main 为 `82564cf`。

## 真实媒体复现

在隔离 ProjectStore 中创建三镜，各采用一段真实 FFmpeg 生成的 1s MP4（运动测试图和不同频率音轨），采用记录全部保留。每次请求都重新 `openProject`，再调用生产 `GET_EPISODE_PREVIEW_TIMELINE` IPC 处理器所用的同一个 `getEpisodePreviewTimeline` 函数，使用真实 FFprobe。探帧函数只用 spy 记录调用，不替换实现或返回值。

先确认正常对照：三次真实探帧成功，窗口为 `[0,1] / [1,2] / [2,3]`，总长 3s。然后分别执行实际文件操作：

| 文件状态 | 修前请求 | 修后请求 |
| --- | --- | --- |
| 暂时移走中间镜文件，采用 ID/路径不变 | 第一镜探帧后，路径检查返回不可用；整集 Promise 拒绝，无时间轴，第三镜未探测 | 返回原三个窗口；只标记第二镜 `unavailable`，第一/第三镜探帧成功 |
| 同路径写入不可解码字节，采用 ID/路径不变 | 中间镜真实 FFprobe 报 `moov atom not found / Invalid data`；整集 Promise 拒绝，第三镜未探测 | 返回原三个窗口；中间镜真实探帧失败并标记 `decode_failed`，仍继续探测第三镜 |
| 恢复原文件 | 两种场景均恢复正常三镜请求 | 两种场景均恢复正常三镜请求，结果与各自正常对照深度相等；恢复文件字节与原文件相同 |

缺文件确实在探帧前就被路径分类，因此另做了同路径真实损坏测试。故障期间与恢复后，三个采用 ID 均未改变。修后健康镜窗口及已解码末帧 PTS 与正常对照完全一致；问题镜的末帧为 null，没有猜测或回退到别的画面。

## 最小修复与门禁

只在已有逐镜探测处局部捕获画面故障，保留现有 finalized plan 的镜序、切点、时长和字幕。返回窗口级问题信息，继续探测后续健康镜。

编辑器为问题镜显示“素材异常”、原文件相对路径、恢复后重试或到分镜导入替换的说明；提供“重试素材”和定位该镜的“去分镜替换”。问题镜及其溶解入画面不创建视频元素；健康镜仍可播放。已有时间轴在重试等待期间保持，修复文件后的成功读回清除标记。编辑器就绪卡不再把坏文件计为有效画面或显示正片已就绪。

**正式导出门禁未修改。** 对两种故障分别运行真实 `preflightEpisodeExport` 与正式 `exportEpisodeToMp4`：预检返回阻塞，正式导出拒绝并且最终文件不存在。测试记录了真实导出拒绝，不将预览可用等同于正片可导出。

## UI 与证据边界

EditorStage DOM 自动化使用三镜 DTO 和测试版 IPC/媒体 API：验证健康第一/第三镜、故障镜无视频、播放按钮仍可用、3s 时间轴保留、2/3 有效画面标记、替换导航目标、重试等待不清空窗口，以及恢复后的中间镜可预览。另以测试版 IPC 回放修前整集请求错误，确认该错误会清空窗口并禁用整集播放。

文件移走/损坏/恢复、FFprobe 调用、生产请求函数和正式导出拦截均是真实本地媒体执行；UI 播放/恢复行为是 DOM 与测试版 IPC 证据。没有真实 Electron IPC 传输、Chromium 解码、桌面视听或完整成片验收结论。

验证：类型检查、lint 通过；相关 6 个测试文件、27 项通过，包含三镜真实媒体、必要 UI、已有配音延长、11.5s 字幕、淡黑、溶解及时间轴控制。保存恢复后三镜夹具后，另重跑三镜 2 项和类型/lint，均通过。本轮未重跑全套测试。

```sh
AIVORA_PREVIEW_FAILURE_EVIDENCE=/absolute/after pnpm test src/main/media/preview-media-failure.test.ts src/renderer/features/editor/EditorStage.preview.test.tsx src/main/media/preview-timeline.test.ts src/main/media/v252-speech-extended-srt.test.ts src/renderer/features/editor/timeline-math.test.ts src/main/media/dip-black-preview-audio.test.ts
pnpm typecheck
pnpm lint
```

证据包的 `before/*.json` 记录修前实际请求和探帧错误；`after/*.json` 记录修后请求、分类、拦截和恢复结果。`after/*-restored-project/projects` 是恢复后的隔离合成三镜工程，可供后续干净桌面环境复测。没有读取用户原工程或真实 AI 账户；未改 main、PR、发布或 Flow。
