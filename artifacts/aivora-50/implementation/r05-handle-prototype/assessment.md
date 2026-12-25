# R05 按句柄移动可行性（研究原型，未进入产品）

隔离命令：`python artifacts/aivora-50/implementation/r05-handle-prototype/prototype.py`。在系统临时目录创建普通文件，以 Windows `CreateFileW` 请求读取与 DELETE 权限、共享模式 0 打开，再由独立 Python 子进程尝试移动源路径与用另一文件替换源路径；分别因 Win32 32、5 拒绝。随后使用 `SetFileInformationByHandle(FileRenameInfo)` 将已打开文件移入同卷隔离目录，关闭句柄后检查原路径消失、目标内容仍为 original；目标已有文件时再次移动失败，两个内容均未覆盖。见 result.json。该脚本不操作用户工程、不安装系统组件。

文档：Microsoft [FILE_RENAME_INFO](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_rename_info)、[SetFileInformationByHandle](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-setfileinformationbyhandle)、[文件系统重命名权限](https://learn.microsoft.com/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information)；Linux [renameat2](https://www.man7.org/linux/man-pages/man2/renameat2.2.html) 使用目录句柄加源文件名，不能据此认为验证后的源 inode 不会在操作前被替换。

可行性：在本机 Windows 普通本地文件上，保持排他文件句柄、通过该句柄检查卷号/文件 ID、类型、链接数、内容摘要并持有至同卷按句柄重命名，原则上可消除原方案“最后路径核验后另一个进程替换源文件再按路径移动”的窗口。此原型只验证了排他打开后竞争替换与按句柄重命名、目标不覆盖，并未实现产品所需的句柄文件身份及摘要检查、受信目录句柄与目录链防重解析/替换、活动任务绑定、崩溃和恢复事务、隔离恢复的同等保护；绝不能据此恢复清理按钮。

限制：打开前替换须由句柄身份/摘要与确认快照比对检测；硬链接、重解析点、无法取得稳定 ID、其他进程占用、跨卷、权限不足、网络/虚拟文件系统不确定时必须拒绝或跳过。目标目录路径本身亦可能被替换，需要验证受信目录句柄及其重命名语义；不能仅依赖绝对路径。已有共享句柄、锁竞争、目标抢占、目录替换、断电、Windows 版本和 SMB/ReFS 行为尚未实测。Linux/macOS 暂无经验证的等价方案，继续阻断；不能以 Windows 成功为跨平台通过，也不能绕过构建/签名/部署成本。现有产品清理及隔离恢复继续安全暂停，R05 未完成。

## 产品集成评估（尚未实现）

当前 package.json 无运行时 FFI 或自有原生 N-API 模块；electron-builder.yml 仅打包 out、package.json 与 resources，`asar: true`，无现成句柄重命名桥接。本机 PATH 亦未发现 cl.exe。用现有 Node fs.rename、路径硬链接或末次 stat 不能形成按句柄条件移动；运行时调用 PowerShell Add-Type 依赖目标机动态编译、引入额外进程/运行策略和不可控环境，不符合交付约束。

可交付候选为在受控构建环境编译自有 Windows x64 N-API 扩展，随应用打包对应架构二进制，构建时配置 asarUnpack/extraResources 和完整性校验；终端用户不需安装 Python、编译器或系统组件。必须证明与 Electron/Node ABI、签名、安装包、升级和架构匹配；组件缺失、加载失败、未知 ABI 或非受支持文件系统时保留安全阻断，不退回路径操作。也可用预编译、签名的最小本地 helper，但需严格单用户 IPC、句柄继承、生命周期与路径授权，攻击面更大。当前没有这些源代码、构建链和发布验证，不应声称已可交付。

要形成可验收实现，原生层须在句柄保持期内核对预览中卷身份与文件 ID、单链接普通文件、非重解析与摘要；目标及父目录通过受信句柄严格约束，绝不覆盖现有目标；定义 SQLite 与文件移动的持久意图、状态转换、目录/数据库持久化和崩溃后幂等恢复，恢复操作同样按句柄保护。测试矩阵需在隔离本地目录实际注入：打开前及打开后源替换、硬链接及符号链接、祖先/目标目录替换、目标并发创建、活动任务、访问拒绝、每个落盘边界强杀、跨卷及不同文件系统。Windows、Linux、macOS、打包版和升级分别验证；对不能证明的情况保持不可操作并提示。该验证链尚未建立，R05 仍为未完成。

## 独立 helper 补充评估

主审指出本机存在 `D:/DevTools/MSYS2/mingw64/bin/gcc.exe`，已实际编译并运行隔离最小 C 程序 `helper-baseline.c`，`gcc -std=c17 -O2 -Wall -Wextra -Werror -static-libgcc ...` 后用 objdump 检查仅导入 Windows 系统 KERNEL32.dll、msvcrt.dll；证明本机可构建无用户 Python/编译器的最小 Windows 可执行文件，不证明该二进制安全或具备完整功能，不应随包发布此演示程序。

可选生产设计：构建时在可复现且固定版本的受控 CI 构建 Windows x64 helper，版本化随安装包 extraResources 携带并签名/校验；主进程仅通过绝对资源路径直接 spawn（禁用 shell），经一对继承管道发送严格版本化、限长度的结构化请求，不经命令行传递任意作品文件路径作为独立公开接口；逐条绑定本次用户确认的项目身份、候选快照与动作，进程退出/通信失败一律拒绝继续。helper 不应开放网络端口或提升权限，必须拒绝额外参数、畸形长度、绝对/父级逃逸、未知协议和不支持的平台。安装包完整性、签名证书、构建重现、更新回滚、Windows x64 与其他架构覆盖均尚未验证；同用户攻击者替换安装资源的威胁需明确产品边界，不能靠路径字符串或硬编码哈希声称供应链安全。

更关键的阻塞仍是：在 helper 内完成不受竞态影响的目录链打开与身份确认（包含目标目录句柄和重解析点）、源句柄身份/链接数/摘要绑定、拒绝目标冲突、跨进程使用中的安全判断，以及数据库意图与文件移动之间强杀后可幂等恢复；需要按动作前后所有边界注入实际故障，覆盖目录替换、目标占位、硬链接、访问拒绝、崩溃、同文件系统限制与不支持的系统行为。隔离原型尚未证明这些性质，继续禁用生产清理和隔离区恢复。Linux/macOS 不以该 Windows helper 覆盖，必须另行安全实现或保持阻断。

## 原生隔离原型后续（不接产品）

使用现有 GCC 命令：`gcc -std=c17 -O2 -Wall -Wextra -Werror -municode -static-libgcc artifacts/aivora-50/implementation/r05-handle-prototype/transfer.c -o artifacts/aivora-50/implementation/r05-handle-prototype/transfer.exe -ladvapi32`；随后依次执行 `python artifacts/aivora-50/implementation/r05-handle-prototype/transfer-test.py` 和 `python artifacts/aivora-50/implementation/r05-handle-prototype/journal-test.py`。

helper 接收实验性批准快照：源文件卷号/文件 ID/SHA-256、源目录与目标目录各自卷号/文件 ID；打开盘符根至叶的各级目录句柄时不共享删除、拒绝重解析点，取得排他源句柄后核对身份、单链接、哈希，同卷且不替换已有目标，按源句柄移动。测试验证更换目录身份、junction 祖先、相同内容替换文件 ID、硬链接、哈希不符、目标已占以及验证后并发抢占目标均拒绝；持锁期间尝试移动目标目录被 Windows 32 拒绝，正常移动通过。各断言及错误码记录于 transfer-result.json。使用受信目标目录句柄加相对名的实验曾返回 Windows 87，原失败保留于 transfer-rootdir-failure.json；当前原型使用锁住路径祖先后的绝对目标名，**仅为受控本机实验，并非已证明跨文件系统安全**。

journal-test.py 创建隔离 SQLite 意图，在事务未提交与已提交时强杀子进程并验证重启记录分别为 0/1；分别在源已验证、文件已移动后强杀 helper，并由新进程调用持目录链与文件句柄的保守检查。当前无论检查结果均返回 blocked_manual，不自动移动或恢复；恢复检查持源句柄期间另一进程替换被 Windows 32 拒绝。移动后将目标替换为同字节新文件会报告不同身份并阻断；将批准后的目标目录整体替换会因目录身份不匹配阻断。详见 journal-result.json。

仍未完成：批准 UI 与真实工程目录身份安全采集、目录层级/移动卷设备/网络文件系统所有语义证明、命名与大小写边界、开放句柄和映射文件等对抗、所有 DB/文件持久化点（含磁盘满与掉电）、恢复期间两个路径不存在状态的原子判定、真实自动恢复、并发任务/作品锁整合、可分发签名、沙箱和系统/架构验证。恢复结果始终人工阻断，SQLite 记录本身并非生产实现；绝对路径、演示性的命令行和测试暂停环境变量不得直接作为生产协议。继续保持产品清理及隔离恢复禁用。

补测：`transfer-test.py` 使用隔离 D: 与 E: 两个卷测试跨卷拒绝且源文件完整；源父路径和目标父路径各自为 junction 时均拒绝。结果见 transfer-result.json。现有 SQLite 小型测试仅覆盖显式意图插入提交前后及 helper 验证/移动前后等选定边界；没有完整产品事务状态机，不能把它描述成覆盖所有事务点。

## 硬链接竞争反例：当前原型失败

在同一隔离测试中，源文件独占句柄与目录链禁止删除共享仍持有时，另一进程成功对源创建新硬链接；严格测试 `python .../transfer-test.py` 现退出码 1，原始观测见 hardlink-race-result.json。此前 transfer-result.json 的 `ok` 只覆盖当时测试矩阵，早于新增反例，不代表当前通过。新硬链接仍指向同一 inode，移动原名不会直接移除该别名；但链接数和命名关系在批准后已变化，且外部若新增原路径引用，移动原名可能使新引用失效。不能仅因其他别名仍存在而声称引用安全。

把目录句柄共享从 READ|WRITE 改为仅 READ 的隔离试验使新硬链接创建被 Windows 32 阻止，但同一 helper 正常重命名也被 Windows 32 拒绝；见 hardlink-no-share-write-result.json。该尝试不能作为可用修复，源码已回到 READ|WRITE 以保留真实失败回归。最后重查链接数只能缩小窗口，不能证明检查到操作之间不会新增链接。缺少可证明的原子方案，继续禁止清理与隔离恢复。
