# 剪辑预览最终时间轴修复记录

- 日期：2026-12-01
- 基线：`main` `82564cfb5e96d59b76cc94da29e80fafeecff919`，`package.json` 2.6.0。
- 修复分支：`fix/preview-finalized-timeline`。不合并 main，不打 tag，不发布。
- 全部素材为程序生成的测试图/正弦波；没有读取用户原工程、配置真实 AI 账户或调用 Flow。

## 变更

主进程通过新的只读 IPC `getEpisodePreviewTimeline` 调用现有 `buildFinalizedEpisodeTimelinePlan`，返回可序列化的镜头窗口、最终字幕、配音窗口和已裁定的转场。预览时钟不再按画面 trim 累加时长；没有新增独立的时长估算器。

编辑器使用最终窗口决定总长、切点、镜头源时间、配音源偏移和冻结尾段。时间轴各轨道按最终秒数定位，溶解区间实际重叠；两路视频和配音在同一重叠窗口推进，字幕使用最终计划的全局时间。画面加载完成后重新定位，暂停拖动也会精确更新源时间。

请求前等待已有保存队列完成。计划附带工程快照标识；剪辑状态一变就同步停用旧计划，忽略取消/过时的异步响应，拒绝与当前工程快照不符的持久化读回。失败时可以重试预览。

## 已完成验证

| 场景 | 最终计划 | 实际正式 MP4 封装时长 | 关键断言 |
| --- | ---: | ---: | --- |
| 5s + 5s，第二镜 7s WAV | 12.120s | 12.166667s | 11–12s SRT 保留，11.5s 烧录画面有字幕；DOM 时间轴 seek 11.5s 显示“快走！”；配音源位置 6.5s，画面进入冻结尾段 |
| 5s + 5s，首镜 7s WAV | 12.120s | 12.168s | 第二镜从 7.120s 开始；7.11s 仍为首镜，7.12s 切换且源位置归零 |
| 6s + 6s，0.6s dissolve | 11.400s | 11.456s | 第二镜从 5.400s 开始；5.7s 两路源位置为 5.7s/0.3s，视频混合与配音音量均为 0.5；6s 后第二镜源位置为 0.6s |

封装总时长与计划差值实测为 46.7–56ms；真实 MP4 回归使用 `<0.1s` 容差，不声称零帧/零采样误差。首镜配音改为源区间 1–4s 后，计划恢复总长 10s、下游切点 5s，配音源偏移为 1s、有效发声长 3s。

最终检查：`pnpm typecheck`、`pnpm lint`、`pnpm build` 全部通过；全套回归 **61 个文件、213 项测试通过**。生产构建仅保留原有 model-registry 混合导入警告。

浏览器演示没有本地 FFprobe，因此明确提示在桌面端读取最终时间轴，不再伪装成可验证的最终预览。

验证分层：

1. **真实 FFmpeg 媒体测试**：生产 planner/预览服务、SRT 导入、正式 MP4 导出和字幕像素检查；FFmpeg 7.1.5，Node 24.22.3，Linux。
2. **DOM 自动化**：`EditorStage.preview.test.tsx` 挂载实际 EditorStage，调用实际时间轴指针和键盘入口；检查字幕、源时间、重叠双音轨、延迟旧响应及快照不匹配。使用 happy-dom，媒体解码被模拟，不能证明 Chromium 解码、声音实际输出或桌面显示效果。
3. **真实桌面**：未完成。隔离 Electron 的 headless 显示启动发生 SIGSEGV。带 TCP 的临时 Xorg 被自动审批拒绝，原因是未认证显示服务的网络暴露；按建议改为仅 Unix socket 后，运行沙箱禁止建立监听 socket。备用 Chromium 下载返回 403。没有绕过这些限制。

执行命令：

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test --maxWorkers=2
pnpm build
# 可选：保留合成工程、正式 MP4、JSON 窗口和字幕采样帧
AIVORA_PREVIEW_TEST_ARTIFACTS=/absolute/evidence/path pnpm test src/main/media/preview-timeline.test.ts src/main/media/v252-speech-extended-srt.test.ts
```

## 待真实桌面复测

在独立干净工作目录运行修复分支，使用上述三类合成素材：从“剪辑”入口拖动/连续播放到 11.5s，核对后段字幕、配音尾句和冻结画面；检查 7.12s 切点与 5.4–6s 溶解；快速切换分集/调整剪点，确认旧计划不回写。再导出并对照 MP4。Windows 和 Linux 打包版本、真实声卡输出、完整真实人工出片流程尚未验收。
