# R02–R06 中期独立复审

范围：对照 `assessment-v3.0.0-0a3b29b/audit-register.csv` 与现有代码和隔离临时库测试；不是最终桌面全项目验收。

| 项目 | 检查与结果 | 限制 |
| --- | --- | --- |
| R02 | 扫描器对重复 ID 清除可打开目录映射，已打开工程操作再次解析目录并核对数据库文件身份；现有测试验证复制后打开、删除均拒绝。 | 尚未在最终冻结桌面包重复操作；不推断所有文件系统竞态已覆盖。 |
| R03 | 迁移前创建完整性验证快照并用标记固定；十次部分升级失败及另一次滚动备份后仍保留原始基线。 | 尚未在真实断电、跨版本桌面包测试。 |
| R04 | 渲染入口在 file 协议缺桥接时停止编辑，客户端同样禁止 file 环境内存回退；显式浏览器 demo 单独处理。 | 本轮为客户端自动测试，尚未模拟实际打包 preload 故障。 |
| R05 | 已有专项覆盖造型、声纹、对白、嵌套撤销引用、预览后变更、隔离及恢复。新增 Windows 大小写反例：`assets/VOICE.WAV` 实际可访问 `assets/voice.wav`，但清理预览把后者误列候选；已交恢复负责人修复，**未通过**。 | 本轮仅预览，没有触碰真实工程；恢复后必须重跑新增测试与原专项。 |
| R06 | 创建镜头核对作品和分集，旧错配先备份再事务修复；删除音乐前检查全部分集引用和损坏 JSON。原专项测试通过。 | 尚未复验打包桌面入口与所有历史数据库变种。 |

命令：`npx vitest run src/main/storage/recovery-independent-review.test.ts src/main/storage/recovery-boundaries.test.ts src/main/storage/schema-v2-migration.test.ts src/renderer/lib/desktop-client.test.ts`。首轮现有 14 项通过、新增 R05 反例 1 项失败；全部作品位于系统临时目录，测试结束清理。

补充：`npx vitest run src/main/storage/recovery-independent-review.test.ts -t 'future-version archive'` 通过：含未知迁移的归档在临时目录中被拒绝，未写入目标作品。`npx vitest run src/main/storage/recovery-independent-review.test.ts -t 'abrupt process exit'` 通过：真实子进程在第二个迁移事务中退出，重开的数据库完整且回滚未提交 DDL，保留的升级前快照不含已提交的第一项升级。进程退出不能代表系统断电或存储硬件故障。

R06 扩展反例：隔离库模拟历史数据中镜头所引用的场次记录缺失，重开静默成功而返回孤儿镜头；`repairCrossEpisodeScenes` 的内连接无法检出。`npx vitest run src/main/storage/recovery-independent-review.test.ts -t 'scene record is missing'` 失败，已交恢复负责人处理；此结果不表示正常创建流程会产生孤儿。

后续复测：原大小写反例在修复后由主审重新运行通过；`pnpm exec vitest run src/main/storage/recovery-independent-review.test.ts --reporter=dot`。此记录保留首轮失败的原描述；外部进程在文件核对和隔离移动之间的竞争仍在核查，R05 未作完整验收。

R06 后续：原孤儿场次失败反例修复后，主审独立重跑 `pnpm exec vitest run src/main/storage/recovery-independent-review.test.ts src/main/storage/orphan-project-protection.test.ts --reporter=dot`，2 文件 5 项通过；拒绝前后数据库摘要不变。包版桌面及其他损坏形式仍待验。
