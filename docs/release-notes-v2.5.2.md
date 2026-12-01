# AIVORA Studio v2.5.2

## 修复：配音延长成片后，导入整集 SRT 不再截断/丢字幕

**问题**：真实配音比画面长时，成片会被延长（例如 5s + 5s 画面，第 2 镜配音 7s → 成片 12.12s）。
v2.5.1 的「导入 SRT」仍按画面标称的 10s 计算时间轴，于是 8.5–10.8s 的字幕被剪到 10s，11–12s 的字幕被直接丢弃；
而正片与精剪素材包按 12.12s 出片，导入与导出不一致。

**修复**：
- 新增 `importEpisodeSrtText`（`src/main/media/episode-srt-import.ts`），在导入时调用与正片、精剪素材包完全相同的
  `buildFinalizedEpisodeTimelinePlan`（实测配音时长、变速、定格尾帧、叠化重叠），导入与导出共用同一份最终时间轴。
  `EPISODE_IMPORT_SRT_SUBTITLES` IPC 与回归测试调用的是同一个函数。
- 检测不到 FFprobe 时拒绝导入并说明原因，不再静默按标称时长截断。
- 字幕时间输入框「出现」上限不再被标称时长卡住（配音延长段内的字幕可正常微调）。
- 字幕轨结构未改动。

## 回归
- 新增 `src/main/media/v252-speech-extended-srt.test.ts`：真实 FFmpeg 生成 7s 配音 → 成片 12.12s →
  导入 SRT（0 截断、0 丢弃）→ 精剪素材包 `subtitles.srt` 1:1 时间戳回读 → 正片 MP4 时长 > 12s，
  10.4s 与 11.5s 帧均烧录字幕。
