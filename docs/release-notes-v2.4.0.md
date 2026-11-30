# AIVORA Studio v2.4.0 发布说明

> 面向漫剧与短剧创作者的电影级镜头表现力、非线性时间轴手感与专业 NLE 交接升级（Windows x64 + Linux x64 · Apache-2.0）。

## 核心新特性

### D1 · 镜头变速、末帧定格、冲击特效与电影调色
- **镜头变速（`0.5x` / `0.75x` / `1.0x` / `1.25x` / `1.5x` / `2.0x`）**：剪辑台实时倍速预览 + FFmpeg `setpts` 与原声 `atempo` 同步输出（人声配音自动保持自然语速不变调）。
- **末帧定格时长（`0–3.0s`）**：基于 `tpad=stop_mode=clone` 自动延长末帧画面以配合悬念停顿与角色名牌展示，并自动豁免导出后静帧质检误报。
- **冲击视觉特效**：支持入镜 `微震屏`、`强震屏`（安全边界裁切零越界）与 `0.28s 闪白冲击`，所见即导出。
- **5 套电影调色预设**：`暗黑悬疑` / `暖金古风` / `赛博霓虹` / `怀旧胶片` / `黑白回忆`，支持整集统一影调 + 单镜覆写（例如古风正片中插入黑白回忆闪回镜）。

### D2 · 焦距构图重构与 9:16 / 16:9 平台安全区参考线
- **每镜焦距重构（Reframe）**：激活后端 `zoom (1.0×–2.5×)` 与 `panX / panY` 焦距裁切管线，横屏素材切 `9:16` 竖屏时可精确居中人物主体、绝不切脸，并自动接入分片缓存键与审片摘要哈希。
- **平台安全区遮罩（仅预览不烧入成片）**：一键开启 `9:16` 抖音/红果顶部状态栏、右侧互动栏与底部文案避让区参考线，以及 `16:9` 90% 动作安全框与 80% 字幕安全框。

### D3 · 时间轴拖拽调镜序、`S` 键无损拆镜（声画连续 + `Ctrl+Z` 可撤销）与复制镜头
- **拖拽调序**：按住视频片段左侧拖动手柄即可直观调整镜序，原子写入 SQLite 并完整接入 `Ctrl+Z / Ctrl+Y` 50 步撤销重做栈。
- **无损拆镜（`S` 键）与复制镜头**：在播放头位置将当前镜头无损拆分为前后两段：
  - 独立对白配音按拆镜点通过 `speechOffsetSec` / `speechTrimEndSec` 精确续播，台词、字幕、动作音效与 2D 包装按时间比例与触发点拆分并保持 TTS 快照有效（拆前拆后声画一致）；
  - 入镜冲击特效仅留前半段，出镜转场、J/L-Cut、接缝音效与末帧定格仅留后半段末尾；
  - 完整接入 `Ctrl+Z / Ctrl+Y` 原子撤销与重做栈（一键无损合回原镜）。
- **细节打磨**：修复 `2D 漫剧包装层` 侧栏紧凑列宽下「出现 / 持续」标签折行问题；修正导出前体检对变速/定格源时长与拆镜切片配音时长的计算。

### D4 · 专业精剪交接包 v2.4（定稿切片 + FCPXML 1.10 `<media-rep>` + OTIO 真实转场）与 GPU 硬件加速
- **专业精剪包与正片共用唯一时间轴**：导出弹窗一键输出面向 DaVinci Resolve / Premiere Pro / Final Cut Pro 的完整交接包，与正式 MP4 共享 `buildFinalizedEpisodeTimelinePlan`（含叠化重叠扣减、后续镜头与字幕/音效同步前移、配音保尾延展与末帧定格豁免）：
  - 定稿切片 `media/SHOT_XXX.mp4`（已按 BT.709 渲染烘焙变速、定格、构图重构、冲击特效、电影调色与淡黑半程），保证交接包与正片所见一致；
  - 4 条真实 48 kHz PCM WAV 对齐分轨（`01_dialogue.wav`、`02_ambience.wav`、`03_sfx.wav`、`04_bgm.wav`）；
  - `timeline.fcpxml`（严格遵循 Apple FCPXML 1.10 `<asset><media-rep kind="original-media" src="file://..."/></asset>` 规范并写入 `<transition name="Cross Dissolve">`）、`timeline.otio`（含 `Transition.1` / `SMPTE_Dissolve`）、`timeline.edl`（CMX 3600）与 `timeline.json`；
  - `subtitles.srt` + 含逐字扫金与 2D 矢量包装的 `subtitles.ass`；全量 `CHECKSUMS.sha256`、`TIMEBASE.md`、`LICENSES.md`（零凭据泄露）。
  - *验证边界说明*：本版已在 Linux/Windows CI 与本机完成 FCPXML 1.10 严格 XML 解析、OTIO 结构与单帧级总时长一致性、以及正片 MP4 vs 交接包对齐回归测试；第三方商业剪辑软件（DaVinci Resolve / Final Cut Pro / Premiere Pro）实机 GUI 导入需在对应宿主环境中做最终核验。
- **GPU 硬件编码自动探测与无损降级**：启动时实测 2 帧真硬编可用性（NVIDIA NVENC / Intel QSV / AMD AMF / Linux VA-API），支持「自动硬编 / 仅 CPU 确定性软编」切换；任一硬编运行期失败自动无损回退 `libx264`（多核自适应线程）。

### 关键生产链路修复（P1 审计闭环）
- **宫格出单同场锁定与防乱序回填**：多镜宫格严格锁定同一场次内的连续镜头，保留原分集 1-based 镜号，并以锁定的 `targetShotIds` 精确回填，杜绝跨场串镜及生成期间拖拽调序导致回填错位。
- **Flow 外采包默认仅列计划生视频镜头**：外采提示词、首帧图与 `pack-manifest.json` 默认跳过 `still_motion`（静帧动效）与 `skip` 镜头，避免重复花额度，同时保留原分集镜号便于按编号回流匹配。
- **接缝预览独立配音尾段精确寻址**：`seam-preview` 在切取前镜最后 2 秒时同步按 `speechOffsetSec` / `speechTrimEndSec` 定位独立配音尾段，修复此前画面在尾段而配音从头播的音画错句问题。

## 校验与安装说明
- 下载后请对照 `SHA256SUMS.txt` 核对安装包完整性。
- 数据库自动执行备份优先滚动迁移 `v2.4.0_008_cinematics_and_reframe` 与 `v2.4.0_009_split_speech_window`，完全向下兼容 `v2.0`–`v2.3` 工程。
