# AIVORA Studio v4 — 绿地重构开发候选

本分支从旧版业务架构重新建立本地优先、以电影意图与统一时间线为中心的制片工作台。Electron + TypeScript + React + SQLite，面向 Windows x64 和 Linux x64。**当前为未正式发布的开发候选 `4.0.0-alpha.1`，不承诺兼容 v3 数据库。** 旧版本提交与文档保留在 Git 历史，真实用户工程及素材不删除。v4 采用独立工程目录和用户数据目录。

## 四阶段

1. **剧本**：原文/修订、来源范围、有序故事节拍、角色身份、长篇分块与结构化导演提案审查。
2. **角色场景**：母资产、角色/场景/道具变体、候选明确采用、真实图片像素核查。VFR 素材明确生成独立 CFR 工作副本，保留原片和映射证据。
3. **分镜**：导演计划、静音故事卷、真实视频候选/锁定、场次 3D 指导片及接缝观察。导演/生成结果不能静默覆盖采用素材。
4. **剪辑**：共用时间线的实际视频和 3D、源帧精准定位、独立声音、字幕、视频合成、技术质检和导出。交付在本阶段内，未验证的可编辑格式明确拒绝而非丢失效果。

## 开发与候选包

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm start
pnpm package:dir       # 当前电脑的独立未签名开发候选目录
pnpm package:installer # 当前平台开发候选安装包；不发布、不覆盖 v3
```

实际媒体处理需要用户独立安装 FFmpeg 和 FFprobe，具有 H.264、AAC、libass 和 loudnorm 能力。可以使用系统 PATH，或明确指定 `AIVORA_V4_FFMPEG`/`AIVORA_V4_FFPROBE`。开发候选不重新分发第三方 FFmpeg 二进制，直至对应源码及全部外部库分发闭环完成审查。字体包含 OFL 许可的 Noto Sans CJK 和许可证。本项目不向开发候选包自动附加音乐。

MCP 本地入口：`pnpm v4:mcp-build`（需 Node 22+ 的 node:sqlite）。见 `src/v4/mcp/README.md`；按用户明确授权的工程和目录启动，默认只读，不提供任意文件、Shell、网络或付费生成旁路。

## 验收边界

- Windows/Linux CI 的真实 Electron 软件操作、FFmpeg 解码/帧数、PCM 样本、SQLite 重开与撤销、实际候选包软件入口分别有日志及测试证据。
- 模型目录发现不等于账户权限；官方 Gemini/OpenAI 请求和可选本地 ComfyUI 适配经过本地合同测试，远程任务必须有真实供应商能力、用户审批与可信赠金-only 资金证据。未知证据默认禁止派发，不使用实付余额或自动充值。
- 静音故事卷、3D 代理、模拟供应商返回、技术质检和 OTIO 本地解析都不是正式影片艺术验收。第三方 NLE 实际打开、真实模型遵循运动指导、真实扣款、完整 2–3 分钟创作质量分别记录，未验证不标通过。

旧版设计文档仅作历史参考，不是 v4 运行时实现。参见 [绿地清理范围](docs/v4-greenfield-cleanup.md) 和各 `src/v4` 模块 README。 
