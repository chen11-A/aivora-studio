# AIVORA Studio v2.5.0 发布说明

> 时间轴不变式全面加固 + 一等公民字幕时间轴闭环（Windows x64 + Linux x64 · Apache-2.0）。

## 核心新特性：一等公民字幕时间轴（`dialogueCues`）

### 1. 时间轴字幕轨可视化直拖（对齐配音波形）
- **独立可拖拽字幕轨（`EditorSubtitleLane`）**：在时间轴配音波形正下方，按精确时间占比渲染每条台词字幕条；静音停顿段清晰留白，开口位置一眼对照波形峰值。
- **左右边缘 `0.1s` 吸附拖拽 + `Ctrl+Z` 撤销**：直接拖动字幕条左右手柄微调出现/结束时间（自动限制在镜头有效时长内并接入 50 步撤销栈），拖完自动将「待核对」状态转为已对齐。
- **检查器微调卡（`ShotSubtitleTimingControls`）**：右侧剪辑面板同步支持数值精调 `出现`/`结束` 秒数，以及一键「铺满」复原整镜字幕。

### 2. 本地零 Token 一键「按配音对齐」
- 基于内置 FFmpeg `silencedetect` 探测镜头配音真实语音活跃窗口（全程离线零模型额度消耗），自动将台词分句锚定至真实发声时段（例如前 3 秒停顿的镜头，字幕自动从 `3.0s` 开口处出现，绝不提前出字）。

### 3. 整集一键「导入 SRT」时间戳对齐
- 支持 UTF-8（含 BOM）、CRLF/LF、`,`/`.` 毫秒格式与多行/基础标签 SRT 文件。
- 自动结合倍速与叠化（`dissolve`）重叠时长，将整集 SRT 时间段精确映射为各镜头局部 `dialogueCues`，导入即对齐，同时支持导出再回流无损闭环。

---

## 跨子系统时间轴与多集交付不变式加固

1. **修复正式成片导出忽略 `dialogueCues` 的缺口**：正式 MP4 成片导出（`export-pipeline.ts`）现与剪辑台预览、专业交接包完全共用 `buildShotSubtitleCues` 与 `buildShotDialogueDuckIntervals`，含前置停顿或手动微调时间戳的镜头在正式成片中按毫秒级时间烧录字幕并按真实对白时段触发 BGM 闪避。
2. **修复拆镜后半段与倍速镜头的入出点拖拽错位**：
   - 拆镜后半段（例如 `trimIn=2s, trimOut=6s, durationSec=4s`）右边界拖拽不再错误夹紧到 `durationSec=4s` 导致画面瞬间被切短 2 秒，而是以原素材真实时长为上限。
   - 倍速镜头拖拽入出点与快捷键设入/出点均按 `playbackRate` 换算源素材增量，并保证裁剪后实际播放时长永不低于 `0.5s`。
3. **裁剪 / 变速联动校正附属时间点（`reconcileShotTimingOnUpdate`）**：
   - 左裁 `trimInSec`、右裁 `trimOutSec` 或调整 `playbackRate` / `freezeTailSec` 时，后端自动平移/缩放 `dialogueCues`、`actionSfxCues`、画面浮层（`overlayCard`）以及拆镜后半段 `speechOffsetSec`；
   - 若字幕因缩短镜头或变速被裁切/挤出，自动标记 `subtitleAlignmentStatus = "needs_review"` 提示核对；越界字幕、动作音效与浮层不再被硬塞到镜头最后一帧形成 50ms 闪烁。
4. **修复叠化后中途对白 BGM 闪避区间未前移**：`seam-plan.ts` 改为优先按 `shotId` 匹配对白闪避区间，确保带前置停顿的 `dialogueCues` 在叠化（`dissolve`）压缩后仍精确与对白同步。
5. **多集交付异构合并容错与状态落盘**：合集导出前先用 `ffprobe` 校验各集编码、分辨率、帧率与音频参数——参数一致走无损流拷贝，遇到混用 GPU/CPU 编码或不同分辨率分集自动切换统一滤镜重编码无缝拼接；若合并阶段发生异常，强制持久化 `status = "partial_failed"`，不再残留在 `running` 状态。

## 校验与安装说明
- 下载后请对照 `SHA256SUMS.txt` 核对安装包完整性。
- 完全向下兼容 `v2.0`–`v2.4.1` 工程数据库，无需手动迁移。
