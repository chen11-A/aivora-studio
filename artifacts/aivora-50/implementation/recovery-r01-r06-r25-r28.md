# 工程恢复专项实施记录

基线与原始反例：`artifacts/assessment-v3.0.0-0a3b29b/developer-audit.md`、`AIVORA-review.md`、`AIVORA-UX-models.md`。下述结果仅说明已执行的测试，不等于整项验收通过。

| 编号 | 已实施与验证 | 待验或限制 |
| --- | --- | --- |
| R01 | 独立 SQLite 锁按数据库设备及文件标识定位，释放连接或进程退出时释放；硬链接别名竞争、杀进程接管，以及真实队列等待槽和模拟 POST 已发送未回应时第二进程无法恢复、最终模拟 POST 一次，均有断言。另在独立子进程分别于发出后、取得远端任务号后、take 已插入但事务尚未提交时强杀，重开后账目 unknown_hold、未多出候选；首进程 POST=1、恢复侧 POST=0，有任务号只进行模拟 GET。 | 不代表真实供应商去重或计费成功；跨账号临时目录、网络文件系统、临时锁文件被外部删除及无文件标识环境未验证。 |
| R02 | 扫描检测同 ID 多目录并冻结，打开前后重扫与检查数据库物理身份；临时库测试打开中加入副本后拒绝打开和删除。 | 目录重命名、物理文件替换竞态、各平台文件标识语义、冲突界面与独立副本导入尚需覆盖；重复扫描的性能影响待测。 |
| R03 | 固定首次升级前快照，失败重试复用；连续十次第二步失败后验证基线完整且不包含第一步变化。 | 逐断点断电、磁盘写满、媒体和账目比对、完整升级后重启尚未覆盖；文件系统断电持久性未证明。 |
| R04 | 桌面 file: 缺桥接阻止进入工作台并显示重试；浏览器仅显式 `?demo=1` 可预览并常驻丢失提示；单测验证 file: 不因演示参数降级。 | 打包 Electron preload 握手、故障窗口及真实编辑重启尚待验。 |
| R05 | 所有持久表文本和嵌套 JSON 归集引用，含造型、声纹、逐句配音及撤销快照；清理前展示拟处理文件，确认后重算引用和摘要，只处理仍与预览一致的文件。孤儿隔离，预览文件与 SHA-256 后恢复，冲突不覆盖。跟踪活动 IPC、付费任务和导出；真实 FFmpeg 子进程仍运行时验证清理门槛拒绝。 | 脱离 IPC Promise 的后台任务和完整 Electron 渲染竞态未证明；预览后外部进程在最后文件校验与移动之间竞争仍需深入测试；缺全部类型旧工程样本。 |
| R06 | 主进程验证场次属于同集；空集先建场，配乐删除检查全剧。已有错配先备份再复制场次修复，测试验证旧备份含原错配且修复后无错配。 | 场次语义复核、旧工程多种交叉引用和窗口全链路尚待验；配乐使用集数尚未在候选界面逐项标识。 |
| R25 | 仅旧库缺说话人列时执行回填；未知迁移只读打开、显示提示、拒绝写和删除，并从只读连接导出备份。 | 全部编辑控件未置灰；真正未来结构不兼容时读取界面可能失败，需独立复制入口和跨版样本。 |
| R26 | 对照 `discovery/round10/initial.json` 的缺素材反例，在隔离库覆盖带摘要缺文件、无摘要但存在、无摘要且缺文件及摘要不符；前者禁止伪装完整包，用户确认后可生成和导入明确标记的救援包，问题报告持久化并在工作台可展开。所有导入分配新作品 ID；同库和空库撤销可用，旧提案原摘要和归属保留为历史且不能沿用。 | 真实 Electron 救援弹窗、大文件/空间不足及全量嵌套引用迁移待验；无摘要素材不能证明内容与原始版本相同。`dispatched_to_network=1` 在恢复中表示不可证明未发送，并非证明已计费。 |
| R27 | 仅携带作品 `.aivora/skills` 与 `active-skills.json`，不复制同目录其他文件；生成带版本、阶段、内容摘要、声明依赖和激活状态的清单。空库与同库重复 ID 导入测试保留模板，实际解析激活技能；无效模板、内容变化、缺失依赖均拒绝恢复并保留原 ZIP；内置同 ID 自定义覆盖有单测。 | 声明依赖仅在归档恢复时校验，不表示运行时已建立依赖调度；尚无多平台及更多复杂依赖格式验证。采纳 `discovery/report.md`、`discovery/models.md` 的“技能内容、版本、依赖与激活状态随作品备份，不带凭据”，未推断其模型效果。 |
| R28 | 点前缀作品创建并重启后重新发现。隔离子进程设置独立 TEMP/TMP/TMPDIR 实测清理保护 `project.db`，仅删除旧孤儿目录。 | 旧作品若使用内部导入或备份保留前缀，仍需明确恢复入口与命名规则；所有平台名称规范尚未覆盖。 |

可复现命令（在仓库根目录，创建隔离临时库）：

```powershell
pnpm exec vitest run src/main/storage/project-write-lock.test.ts src/main/jobs/cross-process-recovery.test.ts src/main/storage/recovery-boundaries.test.ts src/main/storage/schema-v2-migration.test.ts src/main/storage/archive-recovery.test.ts src/main/media/export-guard-project-safety.test.ts src/main/ipc/activity-tracker.test.ts src/renderer/lib/desktop-client.test.ts src/renderer/components/QuarantinedAssetsPanel.test.tsx
pnpm exec vitest run src/main/storage/archive-skill-manifest.test.ts
pnpm exec vitest run src/main/ipc/register-archive-ipc.test.ts
pnpm exec vitest run src/main/jobs/crash-recovery-process.test.ts
pnpm exec vitest run src/main/jobs/job-queue.test.ts src/main/jobs/f16-budget-ledger.test.ts src/main/ipc/register-budget-ipc.test.ts
pnpm typecheck
```

FFmpeg 子进程测试在 `ffmpeg` 不可用时标记跳过。它测试清理门槛及实际子进程生命周期，并不替代 Electron 内完整出片与清理竞争测试。研究采纳情况由主审结合并行研究结果统一记录。

## R43：200 镜批量计划测量

同一台 Windows 本机、同一隔离合成作品、模拟模型目录，不发送网络。`src/main/jobs/batch-plan-performance.test.ts` 先在改动前执行得到三次 775.4、758.4、857.6 ms，中位数 775.4 ms，均读取作品 201 次；改用一次作品快照和镜头索引后，一组测量为 245.1、259.3、294.4 ms，中位数 259.3 ms，均读取作品 1 次（本组约降低 66.6%）。这是本机样本而非跨机器保证；测试对读取次数做断言，不以绝对毫秒数作跨环境硬阈值。修改计划后的镜头提示词，再确认计划时断言抛出漂移错误且模拟 POST 为 0。作品所有权锁和实际发送前的重读、素材摘要与权限检查均保留。

命令：`pnpm exec vitest run src/main/jobs/batch-plan-performance.test.ts src/main/jobs/batch-scheduler.test.ts src/main/jobs/job-snapshot-consistency.test.ts src/main/jobs/cross-process-recovery.test.ts`。本次联合执行 5 个文件（含视觉规范存储）12 项通过。仍需最终全量、不同容量作品和实际用户硬件复测。

## H01 / R51：视觉规范版本与传递

依据 `discovery/round3/storyboard.md` 和 `round3/methods.md` 采纳作品视觉方向、场景光源动机和镜头例外分层，而不将固定色差阈值当作艺术裁决。作品、场、镜分别维护不可变版本及摘要，非空具体字段覆盖上层，例外与参考累加。生成计划保存适用版本及参考文件实际摘要，模型协议不会发送指定样张时阻止提交；确认后规范或参考变化触发漂移。视觉审片使用同一分层快照和文字规范，缓存及迟到结果校验包含该快照。当前审片没有上传规范参考样张，结果明确要求人工比较，不能宣称已比对样张。

`pnpm exec vitest run src/main/storage/visual-spec-store.test.ts src/main/media/visual-review-cropped.test.ts src/main/media/visual-review-freshness.test.ts src/renderer/components/VisualSpecPanel.test.tsx` 已通过：覆盖版本竞争、跨范围覆盖、归档恢复、发前漂移、参考文件变更、真实 FFmpeg 裁后九宫格、审片缓存失效及审片过程中修改拒写。供应商真实接收、桌面窗口体验、规范变更的全部下游影响和人审还需验收。

## R39：项目输出方案持久化

项目输出选项迁移、`readProjectExportOptions` / `saveProjectExportOptions` 及 IPC 已提供，默认标识关闭、文字“AI生成”、房间底声关闭、编码 `auto`。乐观版本与内容摘要防止覆盖其他编辑；`pnpm exec vitest run src/main/storage/project-export-options.test.ts` 验证默认、重启、冲突和备份恢复。单集/批量派发与队列恢复一致性由主审集成验收。
# 追加验证：R01 强杀与 R26 接缝包绑定

- `pnpm exec vitest run src/main/jobs/crash-recovery-process.test.ts --reporter=dot`：4/4 通过；隔离子进程分别在排队预留、网络派发、远端受理和本地事务提交前被终止。排队项通过真实预算 IPC 恢复一次派发，其他不确定项没有重复 POST；远端受理后仅查询状态。模拟服务不代表真实供应商的幂等行为。
- round13 发现备份恢复后接缝包和收件箱仍指向原工程目录。导入事务解除镜头及撤销快照里的目录绑定；运行时只允许扫描本进程为同作品、集、前后镜新建并验证物理身份的回流目录。手选回片仍可导入。重启后需重新导出或手选回片；其他类型外部目录尚需另行审计。
- `pnpm exec vitest run src/main/media/seam-session-bindings.test.ts src/main/media/seam-continuation-loop.test.ts src/renderer/features/editor/SeamContinuationModal.test.tsx src/main/storage/recovery-boundaries.test.ts --reporter=dot`：12/12 通过，隔离 ZIP 恢复保留原目录 sentinel，旧路径和其他作品的会话绑定被拒绝。`pnpm run typecheck` 通过。
# R01 中期复审：不同临时目录导致跨进程锁分裂

原始复现：`implementation/review-r01-r06/lock-temp-replay.cjs` 与 `lock-temp-result.json`，该脚本退出 0 但记录 `isolationBroken: true`。新版本默认将物理文件身份锁置于 `os.userInfo().homedir/.aivora/project-write-locks`，不依赖 TEMP、TMP、TMPDIR、HOME 或 USERPROFILE；同时取得当前 TEMP 旧锁，以阻止同一临时目录中旧版本并发。失败时释放已取得的锁，进程死亡时 SQLite 释放 OS 锁。

验证：`pnpm exec vitest run src/main/storage/project-write-lock.test.ts src/main/jobs/cross-process-recovery.test.ts src/main/jobs/crash-recovery-process.test.ts --reporter=dot` 3 文件 8/8；隔离临时工程中，替换子进程 TEMP/TMP/TMPDIR/HOME/USERPROFILE，硬链接别名仍互斥；子进程强杀后可重获；旧同 TEMP 锁阻断；等待中和已发送的两个队列跨进程阻断且模拟 POST 不重复。`pnpm run typecheck` 通过。

限制：锁目录按 OS 用户账户隔离，不覆盖不同系统账户；旧版进程若使用不同 TEMP 无法被新锁协调，升级期间应关闭所有旧版本实例；inode 为零时退化真实路径，无法证明硬链接别名统一；网络共享/文件系统的锁语义及跨平台尚未实测。该项仍不得标完整通过。

项目目录内增加第二把锁的取舍：同一路径跨账户可用，但跨账户硬链接别名仍无法统一；当前打开流程在判定只读工程前加锁，目录不可写时会破坏只读查看/备份，Windows 删除作品时打开的目录内锁文件也可能阻止删除。暂不引入该锁，需在双账户及不同文件系统环境设计和验证后处理。

## R05/R06 中期独立复审修正

R05 以 Windows 路径规范化和文件系统实际解析的设备号/inode 双重识别引用；引用无法解析、身份未知时停止清理。候选必须为非符号链接、非硬链接、inode 非零的普通文件，预览保存物理身份、修改时间、大小和 SHA，确认时再次核对，不符跳过。符号链接所指的实际素材也按物理身份保护。隔离子进程把预览文件替换为同路径同字节不同文件后未移动；Windows 大小写、斜杠、Unicode 示例、硬链接和符号链接测试通过。本机支持文件符号链接。`pnpm exec vitest run src/main/storage/recovery-independent-review.test.ts src/main/storage/cleanup-case-boundaries.test.ts src/main/storage/recovery-boundaries.test.ts src/main/ipc/activity-tracker.test.ts src/renderer/components/StudioTopbarProjectMenu.cleanup.test.tsx --reporter=dot`：20/20。

限制：JS 大小写转换并非 NTFS 全部 Unicode 折叠规则；实际文件身份比较提供保守补充而非证明全部 Unicode。最终身份检查到 rename 之间仍有非协作外部进程替换路径的极短竞态，现有跨平台接口无法原子比较身份并移动，R05 不得标完整通过。

安全处置：因无法封闭上述竞态，清理和隔离区恢复均暂停实际写操作，保留预览并在界面明确提示不可执行；恢复的 link/hash/unlink 同样可能在检查后遇到来源或目标替换。`pnpm exec vitest run src/main/storage/cleanup-paused.test.ts src/main/storage/cleanup-case-boundaries.test.ts src/main/storage/recovery-independent-review.test.ts src/renderer/components/CleanupPaused.test.tsx --reporter=dot`：10/10，验证两种操作均零移动、隔离区和原文件哈希不变、界面禁用并说明。原先要求实际清理与恢复的测试保持原样，当前无法满足，R05 明确未完成。

R06：独立复审发现旧库的镜头引用已缺失场次时被内连接漏检。现先以只读连接检查场次和分集存在性，再运行任何迁移或修复；缺失时拒绝打开并提示复制完整目录、从备份恢复，不猜造场次。`pnpm exec vitest run src/main/storage/recovery-independent-review.test.ts src/main/storage/orphan-project-protection.test.ts src/main/storage/recovery-boundaries.test.ts --reporter=dot`：14/14，隔离损坏库打开前后 project.db SHA-256 不变。
