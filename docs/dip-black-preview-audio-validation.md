# 淡黑转场原声与 TTS 预览补充验证

2026-12-01；仅 `fix/preview-finalized-timeline` 分支，基线 `76caf5f`。不改 main、不建 PR、不打 tag、不发布、不调用 Flow。

## 先复现，再修复

用两个各 2s 的连续 1kHz / 48kHz 正弦音轨（ALAC 输入以免输入 AAC 延迟影响测量），搭配 320×180 测试视频，调用正式导出使用的 `renderLocalizedSeamTransition`。视频淡黑时长为 0.6s；分别测试省略音频配置（默认 80ms）及 `audioCrossfadeMs: 100`。

将生成 MP4 的 AAC 解码为 48kHz 单声道浮点 PCM，按 4ms（四个完整波形周期）窗口测 RMS，并以同侧切点外 RMS 归一化。每种配置均检测切点前后 5、10、20、25、40、50、60、75、90、120ms 及切点中心，共 21 个采样位置。下表为部分采样：

| 音频淡化 | 相对切点 | MP4 解码增益 | 修前预览目标 | 修后预览目标 |
| --- | ---: | ---: | ---: | ---: |
| 默认 80ms | -40ms | 0.5001 | 1 | 0.5 |
| 默认 80ms | +40ms | 0.4987 | 1 | 0.5 |
| 默认 80ms | 0ms | 0.0145 | 1 | 0 |
| 配置 100ms | -40ms | 0.4004 | 1 | 0.4 |
| 配置 100ms | +40ms | 0.4002 | 1 | 0.4 |
| 配置 100ms | 0ms | 0.0113 | 1 | 0 |

切点中心的有限 RMS 窗口覆盖两侧非零信号，且输出经过 AAC 编码，所以实测值不是零；测试要求解码 RMS 增益与预览目标差小于 0.05。本机两种配置最大差分别为约 0.0146 / 0.0114。

## 修改范围

- 最终 planner 的已裁定转场新增 `audioCrossfadeMs`：淡黑保留 `clampSeamTransitionSpec` 的实际值；溶解记录其实际重叠时长。序列化预览窗口直接传递该字段。
- `previewDipAudioGain` 根据当前镜头的计划出点和前一镜头的计划转场，分别计算线性淡出/淡入；没有写死 80ms，也不根据视频淡黑时长猜音频时长。
- EditorStage 给视频元素的原声和独立 TTS 元素乘相同淡黑增益。原有原声/TTS 混音比例、溶解混合、硬切、全局音乐和母带处理均保留。
- `transition-composer.ts`、BGM 与 master/export 处理没有改动。

最终本地检查：`pnpm typecheck`、`pnpm lint`、`pnpm build` 通过；完整回归 **62 个文件、219 项测试通过**。构建保留原有 model-registry 混合导入警告。

## 验证分层

1. **真实 FFmpeg**：默认/配置两种生产转场 MP4 的 42 个解码采样窗口，对照实际 planner → JSON 序列化 → 预览增益；计划总长均保持 4s、切点保持 2s。
2. **DOM 自动化**：挂载实际 EditorStage，走真实时间轴指针入口；默认/配置 × 纯原声/原声+TTS，共四种模式；每种检查切点前后 120、90、60、40、20、10ms 和切点中心。原声及 TTS 的元素增益符合计划。原有硬切、溶解双音轨、11.5s 后段字幕回归保留。桥接接口和媒体解码为模拟，不代表已完成实际桌面听音。
3. **真实桌面**：本轮未完成，沿用前轮记录的显示环境阻塞；不将 DOM 自动化或打包冒烟算作真人桌面验收。

复现命令：

```sh
AIVORA_DIP_AUDIO_EVIDENCE=/absolute/evidence/path pnpm test src/main/media/dip-black-preview-audio.test.ts
pnpm test src/renderer/features/editor/EditorStage.preview.test.tsx src/renderer/features/editor/timeline-math.test.ts src/main/media/v252-speech-extended-srt.test.ts
pnpm typecheck
pnpm lint
pnpm test --maxWorkers=2
pnpm build
```

## 分支 CI 与发布隔离

已检查同分支 `.github/workflows/ci-release.yml`：支持 `workflow_dispatch`；Windows/Linux 两个 build-and-smoke job 会正常执行，`publish-release` 明确受 `startsWith(github.ref, 'refs/tags/v')` 限制。因此以分支 ref 运行不会创建 Release。

当前环境 `/usr/bin/gh` 可用，但 `gh auth status` 返回未登录任何 GitHub host；已连接 GitHub 工具支持推分支，没有 workflow dispatch 操作。因此本轮没有触发 CI、没有 run ID，也没有可确认的 Windows/Linux 新包或冒烟工件；不能将未触发表述成测试失败或成功。没有读取令牌、登录、改工作流或改用 main 绕过。

在正常已认证的环境可执行用户授权的原命令；触发后须核对 run 的 head SHA 与本修复分支最终提交一致：

```sh
gh workflow run ci-release.yml --repo chen11-A/aivora-studio --ref fix/preview-finalized-timeline
```
