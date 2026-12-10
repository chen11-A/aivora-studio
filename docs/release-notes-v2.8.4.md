# AIVORA Studio v2.8.4 发布说明

> 全栈运行性能、防白屏稳定性、磁盘缓存治理与文档收口版（Windows x64 + Linux x64 · Apache-2.0）。

## 核心优化内容

### 1. 主进程媒体探测提速与零大缓冲校验（A1）
- **`probeMedia` 文件指纹 LRU 缓存**：在 `src/main/media/media-probe-cache.ts` 新增按 `(resolvedPath, ino, size, mtimeNs, ctimeNs)` 键控的 512 槽位 LRU 缓存，剪辑台时间轴刷新与导出预检跳过未变更音视频的重复 `ffprobe` 调用；文件覆盖变更后自动失效重测。
- **`ffprobe` 有界并发调度**：`episode-timeline-plan.ts` 将逐镜串行配音探测改为 4 并发有界调度，`preview-timeline.ts` 将无界 `Promise.all` 收口为 4 并发，长集进入剪辑台不再瞬间拉起几十个子进程。
- **参考图魔数仅读 32 字节文件头**：新增 `detectRasterImageMimeFromFile`（`openSync` + 32 字节 `readSync`），替换 `ref-image-injector.ts` 与 `seam-continuation-analysis.ts` 中为验魔数而整张同步读入多 MB 原图的 `readFileSync`。

### 2. 剪辑台 60fps 播放重渲染隔离、按需拆包与防白屏保护（A2）
- **剪辑台播放热路径隔离**：抽出 `useEditorActions` 稳定操作回调，将 `EditorInspectorPanel` 包裹 `React.memo`，把 60fps 播放头秒数改为按需读取的 ref getter 与离散整集 SRT 索引；同时稳定 `EditorTimeline` 与 `EditorClipsBin` 回调，播放期间不再每帧重协调右侧表单与全轨节点。
- **首屏按需拆包与零冗余就绪计算**：`App.tsx` 对各阶段工作区及全部顶层重弹窗改用 `React.lazy` 按需拆包（首屏主包由 `1,957 kB` 降至 `905 kB`，减少 `53.7%`），打开作品后后台静默预取核心阶段避免切页闪屏；弹窗首次打开前不挂载且不再在剧本/角色页打字时反复重算导出就绪度。
- **顶层防白屏保护（`StudioErrorBoundary`）**：新增桌面端安全边界，遇到意外渲染异常时展示中文恢复页（支持「重试当前界面」「返回作品库」「复制详情」），避免整个窗口白屏。

### 3. 渲染缓存容量上限与原声引用防御保护（A3）
- **自动 LRU 磁盘上限**：`segment-cache.ts`（`240` 文件 / `1.5 GiB`）、`seam-preview.ts` 与 `seam-clip-extractor.ts`（`36` 文件 / `256 MiB`）写入后自动按修改时间淘汰最旧缓存，防止长期剪辑导致 `.cache/` 与 `exports/.seam-previews/` 无限膨胀。
- **清理保护升级**：`cleanUnreferencedAssetsInProject` 补齐对 `shots.preserved_native_audio_json` 的引用白名单保护，并同步回收 `.cache/segments`、`.cache/seam-previews`、`.cache/waveforms` 与 `exports/.seam-previews` 中的可重建缓存文件。

### 4. 文档同步与仓库治理（A4）
- 同步 `docs/用户上手指南.md` 与 `README.md` 至 `v2.8.4`，补齐免 API 网页拆镜、接缝续拍修复闭环、只换画面保留原声、缓存治理与异常恢复说明。
- 清理已完全合并入主线的远端历史分支 `fix/ferry-seam-acceptance`，保持仓库单主线 `main` 整洁。

## 校验与安装说明
- 下载后请对照 `SHA256SUMS.txt` 核对安装包完整性。
- 完全向下兼容 `v2.0`–`v2.8.3` 工程数据库，无破坏性数据变更。
