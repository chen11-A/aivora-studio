# 连续播放进入定格的同步回归

2026-12-01；基线 `f7b7e45700cc629d1a077f094e3d67f8fe59ae37`，仅 `fix/preview-finalized-timeline`。

在实际 EditorStage 中拖到 9.99s，点击 Play，再由受控 RAF 时钟跨过第二镜的本地 5s。将视频元素模拟为小幅超前 `5.020s` 或落后 `4.900s`：两项测试在基线上均失败，视频因普通 120ms 播放容差停在错误位置。

本次只改 `TimelinePreviewMedia.tsx` 的同步：进入 hold（或源/末帧目标改变）时精确定位一次；定格中使用静止容差，后续稳定帧不反复 seek。普通运动播放仍采用原 120ms 容差，独立 TTS 同步保持原逻辑。

修后两项均定位到计划末帧 `4.966666…s`。随后多个 RAF 帧保持同一视频位置，累计 setter 调用仅一次；视频暂停、配音继续 play，时间轴仍处于播放状态。既有暂停 seek、11.5s 字幕、淡黑、溶解与真实 MP4 选区控制通过。

检查：`pnpm typecheck`、`pnpm lint` 通过。相关测试 5 个文件、24 项通过，1 项外部真实 v4 缓存夹具迁移检查因未提供夹具按条件跳过；本轮未重跑全套测试。旧实测证据中的 11 个 MP4 控制文件逐一比对 SHA-256，全部未变化。

```sh
pnpm test src/renderer/features/editor/EditorStage.preview.test.tsx src/renderer/features/editor/timeline-math.test.ts src/main/media/v252-speech-extended-srt.test.ts src/main/media/dip-black-preview-audio.test.ts src/main/media/trim-speech-boundary.test.ts
```

证据边界：连续 Play 测试使用真实组件、按钮入口和时钟逻辑，但媒体 API/解码由 happy-dom 模拟；真实 FFmpeg MP4 作为独立控制保留。本轮没有真实 Chromium 解码、桌面显示或声卡输出的验收结论。未改导出、FFprobe、main 或 Flow；未开 PR、打 tag 或发布。
