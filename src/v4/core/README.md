# AIVORA v4 Phase 0 — 新工程内核

## 边界

- 只认识 `project.v4.sqlite`（application_id AI40 / schema 1），不扫描、升级或删除 v3 工程。创建只接受空目录，旧文件原样保留。
- Node 22+ 内建 `node:sqlite`，与目标 Electron 现有依赖一致。选择一个轻量本地事务域，不引入 Redis、ORM 或外部写服务。SQLite WAL、FULL synchronous 和 BEGIN IMMEDIATE 提供本模块必要的单写者/提交恢复行为；不宣称磁盘损坏自动修复，也不把它误作外部 HTTP 或文件操作的 ACID 事务。参考 [WAL](https://www.sqlite.org/wal.html) / [SQLite 事务](https://www.sqlite.org/lang_transaction.html) / [Node SQLite](https://nodejs.org/api/sqlite.html)。
- Phase 0 元数据规模小，权威内容只有一行 JSON。历史保存正/逆向命令，不为每步历史复制一整个项目。未来用长工程测量写入/历史大小再决定关系表拆分；不可更改公开行为合同。
- `ProjectRepository<Timeline>` 不理解另一组的时间数学。应用层必须注入时间线编译/素材验证（`TimelineValidator`），这个校验在创建、更新、撤销、恢复前执行。Renderer 仅接收脱离 DB 的快照，不能直写 DB。 `types.ts` 是纯数据类型。
- 单一统一命令入口保存接受的项目修改、修订、历史和操作收据；相同 ID 同一内容重试返回**最新快照**，不会重放副作用；如果 ID 对应不同请求则拒绝。基准修订冲突不覆盖新数据。应忽略迟到的较低修订 UI 响应。
- 资产导入由 media worker 处理。DB 只登记 worker 生成的内容寻址标识和实际字节数；登记/定位检查真实文件、字节数、项目相对路径及符号链接边界。 `verifyAssets` 流式再次检查 SHA-256，应用层在预览/输出的媒体输入核验中对实际选中素材的错误作明确处理。Undo 只改引用，不删除原片；缺失/损坏文件仍可重开工程进行诊断。
- 不存在付费或远程 Provider 路径；外部任务账本、付款授权、远程副作用与人工采用将来单独实现，不混入 Undo。

## 最小接口

```ts
const repo = createProject(directory, fixtureProjectInput(emptyTimeline), validateTimeline);
const start = repo.snapshot();
const saved = repo.execute({
  expectedRevision: start.revision,
  operationId: "edit-unique-id",
  command: { type: "renameProject", title: "新片名" },
});
repo.undo(saved.revision, "undo-unique-id");
repo.close();
const restored = openProject(directory, validateTimeline);
```

同一项目的请求与返回要绑定项目会话和单调 revision。多个窗口请求同一实体，Phase 0 采取保守的工程修订冲突；不要静默覆盖或默认合并。

## 证据

独立模块用真实本地 SQLite 和临时磁盘目录运行测试，包含：
- 一集、两场、四镜，无占位素材；创建/保存/脱离快照/重开。
- 真实 SQLite 事务中的修订、时间线裁切、撤销重做、分叉、无效引用回滚、收据去重、并发陈旧操作拒绝。
- 同尺寸错误 SHA、缺文件、拒绝目录外符号链接、保留旧工程文件、拒绝不相关 DB。
- 子进程在未提交 SQLite 写入时退出；重开仅恢复上一个已提交命令。

素材单测使用合成字节来检验存储，不称为视频解码成功。完整 UI 软件内导入、实际预览/导出、Windows/Linux 安装包验收必须在集成分支使用媒体组实际 fixture 后执行；该模块不 API 消费，不发布。

## Phase 3B VFR provenance and observation records

Opt-in VFR normalization returns a separate work package. A video asset's optional provenance
links its CAS derivative ID/bytes to immutable, project-contained vfr/<package>/original.media
and manifest.json paths plus their SHA-256 hashes. Registration validates original, package
derivative, manifest and registered derivative bytes/ranges; arbitrary paths and symlink
components fail. Expensive hashing uses a bounded buffer at registration and explicit verifyAssets,
not during preview playback or every timeline edit. Missing/tampered sources remain diagnosable
after reopen; existing normal assets work unchanged. Content-identical assets with incompatible
provenance are rejected instead of silently dropping or overwriting their source record. Undo
does not remove the original package. The actual frame/audio correspondence is established by the
VFR media worker, not this metadata check.

Observation records are saved in the separate SQLite observations table via saveObservation after
the backend verifies approved evidence files, not in editable film or take selection. Stored
metadata includes manifest basis/evidence digests and findings, never an external absolute path
or image data; the evidence files remain in the independently managed review bundle. Record IDs
are immutable; exact retry returns the existing record. Current status requires matching project
revision, take/shot/asset identity, referenced source interval and adoption/adjacency basis.
Delayed or now superseded results remain historical/stale. saveObservation does not edit timeline,
asset selection, project revision or undo history. listObservations recomputes staleness, not a
claim of artwork correctness or automatic adoption. No VLM dispatch or billing action here.

## Phase 3D V2 overlay state

The production state keeps one overlay document per episode. setEpisodeOverlay requires the
explicit active episode ID and exact overlayTimelineBasis(compileTimeline(currentTimeline)).
An empty document explicitly removes the current episode's overlay. A nonempty document uses
the shared overlay domain's actual placement/opacity/keyframe/unsupported-overlap rules and
requires every overlay asset to be registered with matching SHA-256, still/video kind and
measured video source duration.

The saved picture basis is retained together with the document, not replaced on trim, reorder,
frame-size change or switch episode. Old intent is validated against that original basis rather
than shortened current presentation geometry, so normal master edits and Undo remain possible.
getEpisodeOverlayStatus returns current/stale for the exact episode;
compileCurrentOverlay returns only a valid current compiled overlay plan, or throws when a
retained overlay's picture basis is stale. Renderer/export must use that gate rather than
compile the retained document against the changed master cut. Explicit rebind is the same
setEpisodeOverlay command with a current basis and author-confirmed valid placement. If the
picture is shorter, affected overlay ranges/keyframes must be explicitly adjusted or removed.
Episode switching does not hide/delete another episode's overlay record.

The command is part of normal reversible project editing, not the persistent provider-job status
journal. Tests include real local PNG/MP4 import, compiled first frame, one-step Undo/redo/reopen,
stale/rebind rejection, independent episode documents, corrupt digest/type/range and overlap
controls. Metadata is checked by the repository; file decode/hash during actual composition is
owned by the overlay media worker.

## Recovery regression: durable external results and selected import batches

A successful job owns its returned media independently of the manual asset import journal.
Before this fix, Undo of an earlier manual registration removed the asset record even while
the durable succeeded job and take remained; a late job re-registering an already-undone
asset also made Redo fail with a history mismatch. Both errors reproduced against the integrated
baseline in isolated SQLite tests. Manual Undo now retains an asset only when a succeeded job
references that exact take/asset ID. Redo consumes the corresponding idempotent historical import
step only if the original inverse's asset IDs remain registered and durably owned. Ordinary
manual assets still undo and redo normally; physical managed media bytes are never deleted.
A closed whole-project directory relocation test also verifies the returned candidate remains
resolvable using only project-relative paths and passes actual byte verification after reopening.

The desktop selected multi-file import now copies/probes all files before making one addAssets
transaction. A corrupt/wrong-kind second file cannot leave a hidden first-file registration or
new project revision; the batch reports failure while the existing project and originals remain
untouched. CAS bytes copied in preparation of a failed batch may remain unregistered and may be
reused by a subsequent import; deleting shared content is intentionally not a failure cleanup.
Successful newly registered files create one undo step, duplicate existing registrations stay
canonical, and mixed durable/manual batch undo retains only the independently owned media.
Tests exercise real FFmpeg media import, corruption, actual SQLite registration/undo/reopen and
rollback on invalid managed path. This does not imply real paid job dispatch or automatic
provider recovery from an actual account.

Actual adopted V1 tail reference exports now write a v2 manifest with a one-time receipt ID. The project-owned SQLite `continuity_receipts` table records only that original canonical receipt SHA-256, after successful local extraction and byte verification, independently of edit/Undo revision. Opening a user-selected `manifest.json` requires its original digest in this same project and verifies the sibling PNG and current source/placement; it never registers a receipt from imported JSON. Missing v1/unknown/backup records cannot be re-proven by their self-asserted image SHA. Trusted but changed placement is historical, and damaged files are rejected without deleting originals. Reopening does not re-render, adopt, or authorize a model.
