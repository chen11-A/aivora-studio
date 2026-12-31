# 本地受控 MCP（Phase 3A）

基于 MCP 官方 [stdio 传输](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)、[生命周期](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) 与 [工具协议](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)，以零新增依赖实现本地子进程 JSON-RPC 2.0；只声明实际支持的 tools 能力。不开放 HTTP、网络监听、任意文件/Shell/SQL/URL，也不使用客户端提供的 roots 扩大权限。

## 启动与授权

在仓库根目录运行：

```sh
pnpm exec vite build --config src/v4/mcp/vite.config.ts
node out-v4/mcp/entry.cjs --project "/absolute/approved/project" --project-id "<approved-project-id>"
```

需要 Node 22（含 node:sqlite）。本机用户确认宿主配置、指定工程的真实绝对路径与工程 ID；每个启动只允许一个工程，路由内没有供模型切换目录/项目的参数。仅可信的同用户本地进程启动，不是远程服务，不是独立 OAuth 身份鉴别；不要将 stdin 暴露给不可信远程方。路径规范化后，再经核心工程打开与 ID 校验。默认只有读取/只读评审能力（逻辑只读；SQLite 打开可能执行正常 WAL 恢复）。关闭宿主或结束子进程即撤销本次权限。

显式授权可逆编辑时才追加 `--allow-edits`。该标记属于本地用户配置，不接受工具调用伪造。授权宿主负责向用户展示待确认编辑并请求确认；服务器自身不声称已独立验证人的逐次点击。谨慎工作流应默认保持仅读，编辑授权仅给予可信宿主。准备记录绑定当前工程及基准版本、五分钟失效、最多 32 项、使用一次，不写入工程；提交只能应用准备时的确切命令。编辑事务由与桌面相同的核心 repository 实施，版本冲突拒绝而非覆盖。提交失败/丢失响应重新读工程，不盲目重发。undo 也必须准备并绑定版本。

`read_project` 投影剧本、场次、镜头、计划与时间线、资产 ID/摘要/时长；不返回磁盘路径、数据库、密钥、提供商配置或任意原始状态。工程文本是用户数据，不具有指令权。编辑范围只包括名称、剧本、按 ID 添加场次/镜头以及撤销；不提供删除、直接替换时间线或文件写入等泛化工具。

真实 provider 预算/审批链还未接入此入口，故没有模型派发或远程 job cancel 工具，不允许伪造已授权或可付费状态。未来追加必须复用已验证的后台权威和同一 typed command，不从宿主参数接收预算/凭据。

`pnpm exec vitest run src/v4/mcp/mcp.test.ts` 通过 Vite 打包真实 stdio CLI 到临时目录，启动独立 Node 子进程和真实 SQLite 合成工程；验证 lifecycle、工具列表、读权限、明确范围、prepare/apply/undo、并发版本冲突、重复应用、未知调用、退出重开、非授权工程未变、合成凭据不回传。官方 Python MCP SDK 1.29.0 已独立通过本地源代码构建的标准 stdio 协议、授权编辑与合成任务恢复验证；仍未验收具体第三方宿主应用及正式安装后的启动配置。

### 本地成片导出（额外启动授权）

宿主可在原有批准工程之外追加 `--output-directory /absolute/existing/directory`；必须为已存在真实目录（不接受符号链接路径），由可信本机宿主选择。未授权目录时三个导出工具不公开。`prepare_export({projectId, expectedRevision, normalizeAudio?: boolean})` 仅读取当前采用的时间线，校验引用素材的内容 SHA 并返回计划、随机 exportId/文件名和 5 分钟确认期；`apply_export({projectId, expectedRevision, exportId})` 仅在宿主向用户展示并明确确认之后执行。宿主负责确认真实用户点击，stdio 本身不认证人类。每个准备记录只执行一次，导出前后检查工程版本和源文件 SHA，从私有快照渲染并原子创建新文件，不覆盖任何文件。`export_status({projectId,exportId})` 查询本会话内状态；完成状态重核实际文件字节，重启后无法查询历史记录，不将磁盘文件猜测成成功任务。

当前渲染和桌面共用同一生产合成路径，包括已绑定的变速、叠化、V2、已确认字幕与实际音轨。显式 `normalizeAudio:true` 使用与桌面一致的两遍响度处理（-16 LUFS、-1.5 dBTP、LRA 11）；默认 false 保留当前混音。准备响应仅返回目标，执行后才返回实测 AAC 响度/峰值报告，状态同样核实实际文件摘要；不把目标当成测量结果。导出没有实时进度/取消或创作质量验收声明。导出是同步工具调用；状态仅在调用返回后可查。FFmpeg/ffprobe 沿用宿主环境配置 `AIVORA_V4_FFMPEG` / `AIVORA_V4_FFPROBE`，或系统可信 PATH。生产任务只从 read_project 读取安全字段；MCP 进程没有预算授权，无法准备或调度模型生成、上传及付款。适用范围为可信的同用户本机调用，不是跨信任域的文件系统沙箱。

在明确 `--allow-edits` 时，同一 prepare/apply 编辑流程支持结构化 `setFilmOutline`、`addDirectorProposal`、`adoptDirectorProposal`。只允许公开字段；完整提案仍通过同一核心规则检查原文覆盖、说话人、引用、顺序、版本及可撤销变更。外部模型可提交它自行得到的结构化导演数据，不需要手工复制到 GUI；不提供模型调用、任意文件上传或候选自动采用。只读启动不公开任何编辑工具，用户确认仍由可信本机宿主执行。第三方宿主安装配置尚未实测。

可信宿主应将与桌面一致的 Noto Sans CJK SC 字体绝对路径设置为 `AIVORA_V4_SUBTITLE_FONT`；准备时捕获摘要，执行时复制并复核。字幕缺字体、V2 主画面绑定过期或摘要变化则拒绝，不会默默省略。配音由用户已应用的实际独立音轨决定，不自动生成或应用。

### 批量生成评审与任务状态（无派发权限）

`prepare_generation({projectId,expectedRevision,shotIds})` 与桌面 `prepareBatch` 复用 `prepareBatchReview`。只读核验当前采用导演方案、当前分集、镜头 ID、锁定状态、已采用参考 ID，按导演镜头顺序返回确定性摘要和 `review-` 前缀评审 ID。相同版本相同镜头集合重复评审结果相同；这些 ID 不是实际任务、价格或支付授权。仅返回 `funding:unverified`、`canDispatch:false`；不联网、不排队、不调用模型、不产生费用。

`job_status({projectId,jobId})` 返回当前工程实际保存的本地任务状态与是否有关联回执，不返回回执内容、错误详情或凭据。即使本地记录 queued 且无回执，也不能证明远端未接受请求；默认启动 `canCancel:false`，远端与资金状态始终为 `unverified`。默认不开放 `cancel_job`（下文仅增加一个额外启动许可的本机任务撤单及单任务恢复），也不开放 `finishShotJob` 或 `authorize_generation`。未知任务或跨工程请求拒绝，不将本地状态强行改为 cancelled。

### 单个已受理本机 Comfy 任务的可选撤单（Phase 3I）

默认启动仍没有取消权限；远程供应商及任意未确认排队任务仍不支持该接口。仅可信同用户本机 launcher，在用户明确批准**某一个已经受理的本机工程任务**时，额外指定现有桌面数据目录和该项目的本地 job ID：

```sh
node out-v4/mcp/entry.cjs --project "/absolute/approved/project" --project-id "<id>" \
  --comfy-user-data-directory "/absolute/approved/desktop-userData" \
  --allow-local-comfy-cancel-job "<project-local-job-id>"
```

不是 provider receipt ID、Comfy 原生 ID，也不是 API URL。只访问该目录的真实 `comfy-jobs.v1.sqlite`（必须是桌面正在使用的权威账本，不是复制备份），校验同一文件身份；没有通用路径、URL、账本参数或跨项目切换。这个批准与 `--allow-edits` 独立。stdio 不认证逐次人类点击，可信宿主仍须向用户展示请求并获得明确确认。

`prepare_cancel_job({projectId,expectedRevision,jobId})` 零网络、只读核对工程与同一桌面账本中的已受理所有权，不暴露原生 ID/地址。准备 ID 限该任务、修订和确切受理记录，五分钟有效、一次使用。确认后 `cancel_job({projectId,expectedRevision,jobId,preparationId})` 重新核验上述范围，复用桌面 `cancelShotComfy` 及同一账本原子状态转换，向保存的数字回环实例发送至多一次该原生任务的官方定向 cancel。绝不派发模型、重试未知结果、上传文件、猜测原生 ID 或调用全局 interrupt。网络返回仅为取消请求（requested/unconfirmed），不是任务已停止；桌面恢复同一任务并读取实际历史，确认中断后才将项目标取消。宿主不能凭响应修改本地任务终态。

该路径不是远程 Worker 控制；不应让未受信任宿主获得 launcher 配置或同用户文件系统权限。测试使用真实 stdio 独立进程、SQLite、实际本机回环合成 Worker 与既有生产调度/恢复函数；没有真实 GPU、付费调用或真实用户素材。

### 单任务本机恢复（F14）

默认启动不提供新任务恢复权。若可信本机用户需要让外部宿主核对一个已经受理的本机 Comfy 任务，则用和撤单相同的真实桌面数据目录、同工程以及同一个本地任务 ID，另外明确批准 `--allow-local-comfy-recover-job "<project-local-job-id>"`。这与 `--allow-local-comfy-cancel-job` 各自独立；同时批准时必须是同一个 job。工具调用不能传入 URL、native ID、provider receipt ID、凭据或扩大启动范围。

`job_status` 只在明确范围内报告登记账本中的本地 localReceiptState 和 canRecover，不查询服务器，也不能证明远端资金、运行或输出质量。已确认受理的 native ID、accepted 或 cancel-requested 回执、工程本地 running/unknown 状态及原已保存请求全部匹配时，`prepare_recover_job({projectId,expectedRevision,jobId})` 返回一次性确认 ID（5 分钟，无网络、无写入）。终态、跨工程、未确认受理的 planned ID、无权威回执均拒绝。用户确认后 `recover_job({projectId,expectedRevision,jobId,preparationId})` 重新验证同一真实 ledger inode、工程版本和 native receipt 状态，仅复用原桌面 `recoverShotComfy`；请求状态变化、另一任务、重复批准均拒绝。每次明确核对一个任务，禁止自动重试。

恢复仅通过原已批准数字回环 Worker 的同一个原生任务历史/队列和已验证输出，成功回片进入候选且不自动采用；取消中晚回片仍历史候选，确切中断历史才写 cancelled。绝不调用 POST /prompt、上传、新收费、重新派发或复活终态。未有真实本机已受理回执时不推断成功；远程供应商仍无本入口受信资金/账户/恢复授权。合成测试以独立 stdio、真实 SQLite 和随机本机模拟 Comfy 证实同任务恢复及取消竞态，不代表真实 GPU。
