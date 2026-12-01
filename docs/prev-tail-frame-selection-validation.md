# 上一镜尾帧抽取的裁切边界回归

2026-12-01；开始时远端/本地最新 HEAD 均为 `47a7a11bdd654fb108959541bcdd2c01050f1b8f`，分支 `fix/preview-finalized-timeline`。main 为 `82564cf`。

在隔离 ProjectStore 工程中采用实际视频，注册并调用生产 `SHOT_EXTRACT_PREV_TAIL_FRAME` 命令处理器。Electron 传输和无关命令注册为测试替身，裁切、前镜选择、真实 FFmpeg 抽帧、PNG 保存、下一镜首帧的数据库采纳逻辑均为生产实现。不是直接调用底层抽帧函数代替命令验收，也不是桌面点击验收。

复用既有变帧率测试素材：源 PTS 为 0、0.300、0.900、1.000、1.100s；0.300s 为绿色，0.900s 起为紫色。修前/修后各场景的源 MP4 SHA-256 相同。

| 采用选区 | 修前命令结果 | 修后命令结果 |
| --- | --- | --- |
| VFR `[0.20,0.90)` | 成功并误采纳紫色 PNG，RGB `[252,1,245]` | 成功并采纳保留的绿色 PNG，RGB `[8,253,4]`；已解码末帧 PTS 0.300s |
| VFR `[0.20,0.92)` 对照 | 紫色，符合选区包含 0.900s 帧 | 保持紫色；已解码末帧 PTS 0.900s |
| CFR 30fps `[0.20,0.90)` | 绿色 | 绿色，末帧 PTS 0.866667s |
| CFR 30fps `[0.20,2.90)`，含 coarse seek | 绿色 | 绿色，末帧 PTS 2.866667s |
| VFR `[0.31,0.89)`，无有效帧 | 错误地成功并采纳紫色，首帧版本由 1 增至 2 | 返回失败，无新 mediaPath；原首帧 ID、takes 和 assets 文件列表完全保持，版本仍为 1 |

原因是旧实现从出点减去固定 40ms，再 seek 到后续可解码帧；0.860s 的下一帧正是被排除的 0.900s 紫帧。旧失败回退也可能取到选区外帧。

本次仅修这个已证实问题：命令传递完整 trim-in/out，复用 `probeLastIncludedVideoTimeSec`；实际提取严格限制在 `[trimIn,trimOut)`，对 FFprobe 六位小数 PTS 的下界取 1µs 舍入裕量，上界仍严格排除。保留长素材的粗定位，但不再按固定帧率猜末帧。选区无有效帧时失败，不允许裁切分支回退到片头或全片 EOF。共享探测器仅将错误文字改为适用于抽帧/预览的通用提示。

验证：类型检查、lint 通过；相关 3 个文件、13 项测试通过，包括新增 5 项真实命令/PNG 像素检查，以及已有固定帧率抽帧、原 EOF 抽帧、接缝试片和导出控制。本轮未重跑全套测试。

```sh
pnpm typecheck
pnpm lint
AIVORA_TAIL_SELECTION_EVIDENCE=/absolute/after pnpm test src/main/ipc/prev-tail-frame-selection.test.ts src/main/media/batch2-audit-regressions.test.ts src/main/media/continuity-seams-upgrade.test.ts
```

未改 main，未开 PR，未打包或发布，未使用 Flow。真实 Electron 传输、桌面操作及完整桌面成片仍未验收；此项是生产命令处理器与真实 FFmpeg 媒体证据，不替代这些验收。
