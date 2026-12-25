# 镜头切换、字幕和对比阶段验证

- 版本切换后，整集 SRT 的绑定摘要包含采用画面 ID 与素材摘要；不匹配时暂停整集轨并保留原始内容，界面提示可核对并保留当前画面的原字幕时钟。切回原版本会恢复原绑定；旧无绑定与旧固定时钟需要核对。暂停时仍显示按镜字幕，需作者确认文字。
- `npx vitest run src/shared/episode-subtitle-visual.test.ts src/main/media/episode-subtitle-ripple.test.ts`：4 项通过，包含 SQLite 保存与重开、旧值保留和显式确认。`npx vitest run src/renderer/features/editor/EditorStage.preview.test.tsx`：16 项通过，为 DOM 与模拟桥验证。
- 工作区通知改为自适应独立网格行，展开内容限高滚动。`studio-notices-chromium-20261225.json` 为新构建的隔离 Chromium 154 结果：正常、只读、展开恢复警告及同时存在两种提示时，顶部、通知、主区不重叠，分镜按钮均可点击。只读写保护不由该模拟桥证明。
- 分镜 A/B 同步播放只启用所选一条素材原声，可切 A、B 或静音；原生控件切换也保持独占。界面区分单镜素材原声与整场混音。取消各自循环，按项目入点启动、出点或较短素材结束时两侧停止。
- `ab-fixture-4s.mp4` 与 `ab-fixture-408s.mp4` 是隔离合成样片，FFprobe 视频时长分别为 4.000/4.080 秒、音轨均 4.000 秒；音轨解码 MD5 均为 `b9543ddefa46ca2b63f7c99602837847`，包含非静音 440 Hz 音频。`ab-audio-chromium-20261225.json` 记录浏览器真实媒体元素在 A/B/静音/原生解静音切换和出点停止时的状态，结束位置 4.000/3.996871 秒。该测试使用内存 demo 桥，不代表原生 Electron 或实际整场混音验收。
- `npx vitest run src/renderer/components/ExternalReturnInbox.test.tsx src/renderer/features/editor/EditorStage.preview.test.tsx src/shared/episode-subtitle-visual.test.ts`：19 项通过；定向 ESLint、typecheck 和当时并行工作树构建通过。最终冻结版本仍须全量验证。
