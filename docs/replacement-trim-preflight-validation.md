# 本地素材替换后的可用源时长验收

2026-12-01；核对本地及远端分支 `fix/preview-finalized-timeline` 的起始 HEAD 均为 `0dd0b08cccbdd4f41365beb1598c0ec5c45d427a`，main 为 `82564cf`。

**未复现目标漏报，因此本轮不修改生产算法或预检等级，只增加真实素材回归与记录。** 当前预检已经用 `max(0, 实测画面轨时长 - trimInSec)` 与采用源区间长度比较。`git blame` 表明减去入点的逻辑来自已有 `4a720c8`；本轮没有引入这一逻辑。渲染进一步将可用源时长限制在采用区间内，对本次不足时长和空区间的判定一致。

## 真实媒体和操作

在隔离 ProjectStore 中，以真实 FFmpeg 生成 6 秒动态 `testsrc2` + 330 Hz 音轨，再产生 4 秒短片。各组先导入 6 秒版本，再通过本地导入相同的 `probeFileDurationSec` 与 `importShotTakeFromPath` 路径导入替换版本并自动采用。没有 mock 时长、素材、FFprobe、预检或渲染；未调用外部模型。

每组保持四秒镜头，导入前后逐字段核对台词、字幕、台词字幕 cues、duration、trim in/out、倍速与手工定格均不变；旧版本记录保留，采用 ID 改为新版本。随后执行真实 `preflightEpisodeExport`、生产预览时间轴函数及正式 `exportEpisodeToMp4`。对成功的 MP4 再以真实 FFmpeg `freezedetect=n=-60dB:d=1` 独立检测。

| 替换版本/采用区间 | 预检结果 | 实际渲染/探帧 |
| --- | --- | --- |
| 6s，`[2,6)` | 无 shortClips、无短素材 warning | 正式 MP4 成功；无 ≥1s 冻结 |
| 4s，`[2,6)` | `clipDurationSec=2`，明确“可用画面 2.0s”；`ok=true`，保持非阻塞 warning | 正式 MP4 成功；检测到从 2s 起的末帧补齐，输出仍约 4s |
| 4s，`[0,4)` | 无 shortClips、无短素材 warning | 正式 MP4 成功；无 ≥1s 冻结 |
| 4s，`[4,8)` | `clipDurationSec=0`，明确“可用画面 0.0s”；现行预检仍是 warning、`ok=true` | 真实探帧无有效选区帧：末帧 null、`decode_failed`；正式导出失败，最终 MP4 不存在 |

FFmpeg 在尾部冻结仅报告 `freeze_start` 时，检测区间末端使用生产 `parseDetectIntervals` 的 EOF 收尾规则；原始日志保留于证据包，不把该末端说成 FFmpeg 单独报告的 `freeze_end`。

空区间没有被填成正数可用时长或猜测末帧。但有一个现存说明边界需要保留：预检的通用 warning 仍说“导出将自动末帧停帧补齐”，并没有预先阻塞零帧区间；实际正式渲染失败的通用消息为“导出未完成（临时工作目录被中断或不可访问）…”。本轮按“未复现目标漏报则不做推测性修改”和“不扩展行为”的范围，**没有更改这个现存 warning 文案或导出失败消息，也不宣称空区间可以正常导出**。测试要求零可用时长、无有效预览帧及正式导出不留下文件，不固定空区间的未来预检等级。

## 验证与证据边界

新增 4 组真实素材回归及既有 8 项回归通过，合计 2 个文件、12 项通过；类型检查与 lint 通过。既有 `export-pipeline.test.ts`，覆盖短素材 warning、损坏素材拦截、裁切、音轨不等长补齐和其他正式渲染行为。本轮未运行全套测试。

```sh
AIVORA_REPLACEMENT_TRIM_EVIDENCE=/absolute/evidence pnpm test src/main/media/replacement-trim-preflight.test.ts src/main/media/export-pipeline.test.ts
pnpm typecheck
pnpm lint
```

这是本地生产函数与实际媒体自动化验收：本地导入使用与 IPC handler 相同的探测/写入路径，但没有执行真实 Electron 文件对话框或 Electron IPC 传输，也不是测试版 IPC/UI 证据。未完成桌面视听或整片出片验收。证据包含源片、替换片、隔离工程、三组成功的正式 MP4、检测日志、所有预检/预览/导出结果；空区间没有最终 MP4。

不改 main、不建 PR、不发布、不用 Flow，不读取真实账户或用户原工程。
