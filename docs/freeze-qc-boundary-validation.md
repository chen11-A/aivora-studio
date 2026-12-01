# 手工定格与补音定格的 QC 豁免边界

2026-12-01；起始本地及远端修复分支 HEAD 为 `ea2bcbf56bcb98c06f2bec690347c9a8f49752fc`，分支 `fix/preview-finalized-timeline`。main 为 `82564cf`。

## 真实媒体复现

沿用长配音回归的隔离 ProjectStore、5 秒视频与 7 秒独立 WAV 夹具方式，画面改用运动 `testsrc2`，避免源片自身静止影响冻结检测。独立 WAV 前段为 880 Hz、最后 0.5 秒为 1320 Hz，作为可量化尾段标记。每组调用生产 `exportEpisodeToMp4` 的 formal 模式、执行实际 QC，再单独运行真实 FFmpeg `freezedetect=n=-60dB:d=1`、解码帧 MD5 和 PCM；未 mock FFmpeg、探测结果、导出或 QC。

| 设置 | 计划/实际时长 | 实际冻结区间 | 修前豁免/提醒 | 修后豁免/提醒 |
| --- | --- | --- | --- | --- |
| 7s WAV，手工定格 0s | 7.12 / 7.154362s | 4.966667–7.154362s | 无豁免；1 条冻结提醒 | 同左 |
| 7s WAV，手工定格 0.10s | 7.12 / 7.154362s | 4.966667–7.154362s | `[5,7.12]`；0 条，误豁免补音定格 | `[5,5.10]`；1 条冻结提醒 |
| 无独立配音，纯手工定格 2.12s | 7.12 / 7.154362s | 4.966667–7.154362s | `[5,7.12]`；0 条 | 同左，保持正向豁免 |
| 无独立配音，纯手工定格 1.01s | 6.01 / 6.037s | 4.966667–6.037s | `[5,6.01]`；0 条 | 同左，保持正向豁免 |

FFmpeg 原始日志报告 `freeze_start=4.966667`，直到文件结束没有 `freeze_end`；表中末端沿用生产 `parseDetectIntervals` 的规则，以容器总长收尾，不声称它是 FFmpeg 单独报告的结束 PTS。

两组长配音的 214 个解码帧、冻结区间完全一致；纯主动 2.12s 定格也得到相同的画面帧。每种设置各自修前/修后的 MP4 **字节完全一致**，解码帧、检测区间、时长和音频尾段测量也完全一致（见证据包 `comparison.json`）。

长配音两组在 6.9s 均检测到完整的尾段 1320 Hz 标记（幅度约 0.223），音轨解码覆盖约 7.147s，未被 5s 画面或手工定格截断。这是合成音频尾段保留证据，**不是对真人台词尾句的听审结论**。

## 最小修改

`episode-timeline-plan.ts` 与 `export-pipeline.ts` 的现有定格豁免末端，均从“补音后的镜头末端”改为“镜头起点 + 原有 activePlaybackSec + 明确设置的 freezeTailSec”（使用现有 `win.effectiveDurationSec`）。仅影响 QC 豁免元数据；不改变渲染时长、手工定格值、台词或音频。没有改动冻结阈值、±0.35s 检测容差、正式导出门禁或缓存版本；真实媒体字节不变，缓存无需失效。

纯主动定格两个实测对照继续豁免；另有纯信号测试覆盖浮点小差值及一帧检测偏差，避免把正常主动定格误报。冻结提醒仍为原有非阻塞 warn，不升级或放松正式导出规则。

## 验证与边界

新增回归 2 项通过（含 4 组真实正式导出），既有相关回归 20 项通过、1 项跳过（v4 缓存迁移依赖外部基线，本轮未设置）；合计 6 个文件、22 项通过。类型检查、lint 通过。既有相关回归包含 export-qc、export-pipeline、trim-speech-boundary、v252-speech-extended-srt、preview-timeline；涵盖既有导出拦截、温缓存、11.5 秒字幕、配音延长与溶解切点。本轮未运行全套测试。

```sh
AIVORA_FREEZE_QC_EXPECT_OVEREXEMPT=1 AIVORA_FREEZE_QC_EVIDENCE=/absolute/before pnpm test src/main/media/freeze-qc-boundary.test.ts # 仅基线生产源码
AIVORA_FREEZE_QC_EVIDENCE=/absolute/after pnpm test src/main/media/freeze-qc-boundary.test.ts
pnpm test src/main/media/export-qc.test.ts src/main/media/export-pipeline.test.ts src/main/media/trim-speech-boundary.test.ts src/main/media/v252-speech-extended-srt.test.ts src/main/media/preview-timeline.test.ts
pnpm typecheck
pnpm lint
```

证据包保留修前/修后的 MP4、隔离工程、源片/WAV、解码帧 MD5、PCM、真实检测日志、结果 JSON 与比较记录。以上为本地生产媒体函数自动化，未经过测试版 IPC，也未执行真实 Electron 桌面视听验收。不读取真实账户或用户原工程；不改 main、不建 PR、不发布、不花 Flow 点数。
