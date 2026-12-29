# AIVORA Studio

当前内测线见 [M5 版本、任务和验收入口](docs/m5/README.md)。仅以冻结清单指定的 Windows x64 候选作为本轮桌面基准。
> 面向漫剧与短剧创作者的本地优先桌面工作台（Electron 36 + TypeScript + React 19 + `node:sqlite`，面向 Windows x64 与 Linux x64）。

媒体导出需要可用的 FFmpeg 和 FFprobe。Windows 打包版优先检查随包 `media`，再检查 `AIVORA_FFMPEG_PATH`、`AIVORA_FFPROBE_PATH` 指定的一对工具和 `PATH` 各目录内的配对。只指定其一时查找同目录配套工具，版本不一致则整组跳过。源码仓库未附带这两个二进制文件。发行包是否包含它们及具体版本需以实际探测结果为准。硬件编码不可用时可使用 CPU 编码器 `libx264`。

## 核心设计原则

- **固定外框、画面为王**：固定 `48px` 顶栏（作品库 · 五阶段胶囊 `剧本 / 角色场景 / 分镜 / 剪辑 / 交付` · 受控 MCP · 任务 · 模型中心）+ `28px` 底栏，覆盖 `1920×1080`、`1280×800`、`900×700` 与 `390×844` 窄窗/移动端及深浅色主题。
- **零丢稿与本地优先**：单作品独立文件夹 + `node:sqlite`（WAL + 显式事务 + 迁移前自动滚动备份）+ 切集/退出同步刷盘 + `VACUUM INTO` 一致性 ZIP 备份。
- **确定性交付与安全边界**：凭据强制走系统安全凭据库（Windows DPAPI / Linux Secret Service / macOS Keychain），拒绝明文降级；正式导出前执行人工审片 + 内容/技术双质检，支持单集正式成片、试片、多集断点续跑合片及专业 NLE 精剪交接包（`FCPXML 1.10` / `OTIO` / `EDL` / `SRT` / `ASS` + 4 轨 48 kHz WAV）。
- **费用与能力** 按账号、目录证据和用途确认模型。ChatGPT 套餐、OpenAI 或 Google API、可选 Flow 网页分别核对，旧 Grok 会员连接不接新单。预算和冻结按作品执行，未知费用禁止自动重发，查单限已支持的服务和原受理号。

## 开发命令

```bash
pnpm install
pnpm dev          # 启动桌面开发环境
pnpm typecheck    # TypeScript 严格检查（node + web）
pnpm lint         # ESLint 检查（含单文件 <= 500 行门禁）
pnpm test         # Vitest 单元测试与真实 FFmpeg 回归测试
pnpm build        # 编译 main / preload / renderer
pnpm audit:layout # Chromium 多视口（1280/1920/900/390）深浅色 + 动效与几何审计
pnpm build:win    # 构建 Windows x64 NSIS 安装包
pnpm build:linux  # 构建 Linux x64 .deb 与 .AppImage 安装包
```

## 文档

- [用户上手指南（v2.9.0）](docs/用户上手指南.md)
- [v2.9.0 发布说明](docs/release-notes-v2.9.0.md)
- [v2.8.6 发布说明](docs/release-notes-v2.8.6.md)
- [v2.8.3 发布说明](docs/release-notes-v2.8.3.md)
- [v2.8.0 发布说明](docs/release-notes-v2.8.0.md)
- [v2.6.0 发布说明](docs/release-notes-v2.6.0.md)
- [v2 架构与工单接线总表](docs/v2-wiring.md)

### 不填 API Key，用 Gemini 网页拆镜

在「剧本」点「用 Gemini 网页拆镜（免 API）」，复制指令并打开系统浏览器。在 Google 的网页中自行登录、发送指令，然后把完整 JSON 回复贴回 AIVORA。提交给 Google 前可检查指令；它包含本集剧本和角色、场景名称。回填只生成待审提案，仍需点击「采纳」才会写入镜头；改稿后必须重新生成。入口不读取 Google 登录凭证、不后台调用 Gemini API、不替用户发送剧本，也不把网页回复标为已验证的模型调用。一次处理一集，超长剧本先分集。

### 实验功能：Google Antigravity 自动导演拆镜

1. 按 [官方安装及认证文档](https://antigravity.google/docs/cli/install/) 安装 agy CLI，在终端运行 `agy`，使用个人 Google 账户登录（不要选择 API Key 或 Cloud 计费方式）。
2. 在官方 CLI 的 `/config` 中确认 Use AI Credits 关闭。AIVORA 会检查已知的本地配置，但不能证明实际账户套餐、额度或账单。
3. 在剧本页打开「Google 账户拆镜（免 API）」，点击「开始 Antigravity 自动拆镜」。本集剧本和角色、场景名称将提交给 Google，生成结果仅用于预览提案，确认采纳才写入项目。取消、失败、额度不足或剧本改变均不会自动切换付费 API 或写入旧提案。

本功能仅调用原版官方 Headless CLI 执行完整导演 Agent 任务；不读取 OAuth Token、不代理任意模型请求、不共享额度。网页回填仍可使用。官方 [服务条款](https://antigravity.google/terms/)、[FAQ](https://antigravity.google/docs/faq/)、[Headless 接口](https://antigravity.google/docs/cli/headless/) 为接入依据。首版仍需 Windows/Linux 真实个人订阅账户验证，CLI 登录与计费设置由用户管理。CLI 可能按其自身政策保留会话；AIVORA 只清理自己的临时任务目录。

#### Antigravity 接入安全边界

导演入口拒绝已知 API Key / ADC 环境和自定义 modelProvider，不自动修改用户配置；CLI 参数预检失败时不执行导演任务。采用官方 read_file 工具、关闭命令执行、检查工作目录访问配置；运行时实际权限隔离仍需真机验证。取消与超时等待本次 CLI 子进程 close 后才释放任务锁，但不能保证已经发送的云端请求未消耗额度，也不能证明 CLI 全部子孙进程均已结束。导演 Agent 在单次任务内执行整集统筹、逐场编排及复审，并返回现有 continuityIn/Out、allowedChanges 协议中的角色站位、道具与灯光状态。并非独立多 Agent 调度或分场断点续跑。

#### 连戏状态进入生成请求

首帧只编译 continuityIn，尾帧只编译 continuityOut，视频编译完整开场、变化和收镜状态。尾帧按目标区域选择场景图；当有明确区域时禁止无关场景引用回退。计划锁定和发送前漂移检测使用相同目标编译，避免修改状态后继续发送旧请求。已添加渡船钥匙交接回归用例；实际视觉效果仍需生图、视频供应商实测。
