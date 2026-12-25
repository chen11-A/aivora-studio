# R47 开工与续编验证（实施中）

迁移 040 将创意／正文选择持久到分集；旧作品仍标记 legacy，由用户可显式更改。新建页提供创意与空白或正文起点；分集可更改，采用创作草稿后为正文。离线拆镜、在线拆镜审片和预分场应以明确类型优先，只有旧作品沿用启发式。内容类型写入后仅更新相应字段，避免迟到响应覆盖用户新写的正文。

本机续编记录按作品 ID 隔离，打开已有作品恢复阶段、集和镜；原镜已删除时只在同场查找最近镜并提示，找不到同场镜则明确提示。剪辑台缩放按作品及集保存，游标按镜内偏移保存；主动选择阶段／集／镜或拖动游标取消待恢复游标。个人位置保存在本地应用配置，不随作品备份转移。

专项：`pnpm exec vitest run src/main/skills/explicit-content-mode.test.ts src/renderer/store/resume-playhead.test.ts src/renderer/store/resume-position.test.ts src/main/storage/episode-content-mode.test.ts --reporter=dot` 4 文件 5/5；`pnpm run typecheck` 通过；`pnpm run lint` 0 错、2 条既有测试行数警告。原 project-store 清理成功测试因 R05 安全暂停失败，未改其断言。

隔离 Electron 非最终快照：本目录 src 快照与独立 out 同源，`pnpm exec electron-vite build` 后依次运行 `node artifacts/aivora-50/implementation/r47-desktop/replay.cjs`、`fallback.cjs`、`two-projects.cjs`。实际新建隔离工程，测试无标点正文、创意类型、用户改为正文、跨重启、两个作品隔离、1.51 秒游标和 150% 缩放、第二镜删除后同场回退与提示。结果分别保存在 result.json、fallback-result.json、two-projects-result.json；无真实网络、无页面异常。三个脚本依赖先前脚本创建的隔离状态，不可将已有 profile 当作空白环境直接重复第一脚本；复跑应新建隔离目录并复制快照和脚本。测试快照不含后续 jumpToShot 取消恢复和迟到类型响应局部修正。

未验：主动用户操作与异步预览加载真实竞争、镜头剪辑变更后游标边界、脚本文本光标、不同作品复制后的偏移、最终集成版本 Electron 全量重启及跨平台。故 R47 仍不得标为通过。

补充：`h01-desktop/r47-race-2.cjs` 同快照隔离测试第二镜跨阶段聚焦，重启后在预览 IPC 人工延迟 2.5 秒期间切回分镜并主动选第一镜，延迟后仍保持第一镜；`race-result-2.json`。首次 race-result.json 中标尺点击位置实际落在第一镜，不能据此单独证明同步错误；改良脚本在拖动前增加第二镜断言并使用第二镜内的标尺坐标。同期 `resume-playhead.test.ts` 验证主动选镜取消待恢复标记。最终完整构建及脚本文本光标仍待验。
