# Production persistence and local inbox, Phase 3A

- The current episode uses the existing single timeline path; inactive episode timelines are stored
  once in `production.episodeTimelines`. Explicit `selectEpisode` swaps these within a single undo
  command. New episodes require an initial timeline. Known shot associations may not cross episode
  boundaries. Shared film identities, scene stage, assets, and job records remain project-owned.
- Film variants have independent identity/revision and reference-role slots. A variant's face choice
  does not replace the base identity's face or other variants. Source/outline revisions and candidate
  IDs are immutable. Explicit selection of actual reference versions, not their display names, is
  saved in a shot's basis.
- `addShotTake` adds a local imported immutable candidate; it does not claim the video was generated
  with references (an unknown/local reference list may be empty). `adoptShotTake` explicitly changes
  one selection and optionally the intended active timeline as a single reversible action. No
  auto-adoption or media overwrite. Lock blocks switching to a different candidate and new queued
  generation. Previously adopted media remains available after source change. Stale new candidates
  can be stored for review but cannot be adopted against invalid bases.
- `queueShotJobs`, `markShotJobRunning`, and `finishShotJob` record LOCAL workflow status, not a
  provider API call, price, remote cancellation or refund. The opaque providerReceiptId refers to
  the global prepared-request ledger; provider dispatch and accounting remain outside the project.
  The local command receipt and data commit atomically. Identical job IDs never create another
  attempt; changed request/receipt or contradictory terminal result fails. Unknown state survives
  restart and cannot be requeued automatically; a trusted reconciliation may record actual result.
  Successful result includes immutable take and optionally already copied, verified media asset in
  the same transaction. The caller must run real media decoding/verification first. Async status
  and result inbox survive ordinary edit undo/redo without cutting its redo branch. No model call
  is made by this module.
- Subtitle documents are per episode; source clip, beat, shot, candidate, source range and text are
  retained independently from variant languages/voice source. Known beat text and media ranges
  validate, prior manual edits cannot be replaced by an automated variant. Compilation and voice
  track construction are owned by the sibling subtitle module.
- Tests use genuine SQLite project creation/commands/reopen and synthetic managed storage bytes;
  they do not verify media image/video decoding, paid generation, artistic quality, or remote
  accounting. Integration must use the actual media worker and provider gate. Single project
  script/outline can contain all scenes across episodes; no separate duplicate script schema.
  Full huge serial project performance and cross-project sharing need further measurement.

Design references (no copied code):
[Kitsu production hierarchy](https://github.com/cgwire/kitsu-developer-documentation/blob/main/docs/guides/production-setup.md)
and [publishing](https://github.com/cgwire/kitsu-developer-documentation/blob/main/docs/guides/publishing.md)
separate episodes, shots, assets, and versioned preview reviews.
[Temporal Activity idempotence](https://docs.temporal.io/activity-definition) motivates separating
external side effects from replayable user editing. No Temporal/Kitsu runtime introduced: retain
the proven SQLite transaction and global provider ledger.

### 长视频分镜候选（人工确认切点）

参照 [OpenTimelineIO 的 source_range / available_range](https://opentimelineio.readthedocs.io/en/latest/tutorials/time-ranges.html)，保留单份原始媒体及其真实可用区间。一个 `registerShotGroup` 命令提交同一集当前导演方案中的两个或更多镜头、按源区间递增的稳定候选 ID 和原视频 SHA-256。每个半开源区间必须在已登记视频实测时长内，不重叠；允许剪掉中间未使用的画面。组成员持久化同一 group ID 和人工切点依据。不复制、不改写原片，不自动采用、解锁或改时间线；用户可独立选择其中某镜头，锁定及旧剧本基准仍然生效。登记、重做与明确采用组成员时核对实际原始媒体摘要。人工切点不是模型理解剧情、说话人或表演质量的证据，原始视频未被重新生成。

同一面板可显式分析已导入的短原片（≤60秒、3600实际帧、256MiB、约4K像素数量；90秒操作上限）。使用 [FFmpeg scdet](https://ffmpeg.org/ffmpeg-filters.html#scdet) 默认阈值10，逐帧核对 FFprobe 原生 PTS、源 SHA 和实际相邻画面；超过12个只展示分数最高的12个，明确总数。闪光可能误报、渐变可能漏报，未发现候选不代表没有切点；分数不是置信度，不做目标 beat 匹配。VFR 原片须先走已有明确 CFR 工作副本流程，候选仅对应所选副本。只有真实 PTS 和现有项目源帧采样都精确对应时显示项目帧，否则不舍入。证据是可取消、绑定当前修订与分集的私有只读预览，不填充或修改人工区间、不登记/采用候选；不影响原片、锁定视频、配音和时间线。更长原片或无法分析的素材仍可使用原人工流程。

- Omni 参考图从实际采用的 CAS 素材读取，`media/<sha>.media` 不具有图片格式语义；通过原始 SHA-256、真实 PNG/JPEG 签名和 FFprobe 静态帧解码确定正式 MIME。无不支持格式的回退或转码。

### 已有字幕及实际配音的原地控制回片采用

控制片回片完整保存，采用仍仅使用先前批准的原剪辑区间，不包含生成尾帧。
若当前片段存在源定位字幕，必须在候选面板明确确认一次“采用并重新定位字幕”。
只允许同一完整片段、原文台词不变、1× 单 cue 且每一现有语言均可准确投射至完全相同的
呈现区间；剪切不完整、拆分、变速/定格、叠化或声音冲突等情况拒绝，不改变旧剪辑。
采用和字幕新源锚点是同一次可撤销命令；原字幕版本及源定位保留在历史，新的 line ID 不携带旧逐词审批。
已绑定音频保持原资产、源范围和实际位置；尚未采用的配音不会被自动放入时间线。
其它音轨、邻镜、旧视频候选均保留。历史语音和观察证据不得成为新画面的审片结论。
原舞台绑定仍指向原素材；重拍不能证明新画面的表演、3D动作一致性或口型。

### 本地候选固定剪辑窗口换用

普通候选采用仍按素材长度连动后续画面；已经应用旧素材锚定的字幕/配音不能被普通换片静默清掉。当前单个等长、1×、无相邻叠化的既有镜头可另选“固定窗口换用（保留声音与剪点）”，只替换已采用候选引用及必要的同句字幕源锚点，显式确认后保持各语种显示时间、录音及独立音轨的位置/增益/声道不变。新旧候选真实摘要在提交及重做时核验；历史候选、镜头锁和其它剪辑不改。已启用素材原声或当前分集存在主画面绑定叠加轨时拒绝，不自动改变声源或叠加依据。新字幕身份不沿用旧逐词审批；未重定位的历史/其它字幕必须在所有已保存语种保持实际 cue 不变，不能因旧候选回归自动恢复字幕。该操作采用用户已导入的真实视频，不是局部生成、mask、extend 或模型编辑；这些仍须具备实际供应商能力及批准范围。

### F06 本地剧情匹配实验候选（不等于语义质量验收）

长视频镜头组中先勾选当前已确认的 2–6 个导演镜头，再选择“选择离线模型并分析剧情候选”。可留空分析整段，或填写合法的项目源帧半开区间；每次至多 12 个真实确认节拍、60 秒/3600 原片帧/256 MiB、14 个有序真实采样画面。实际 native PTS 与原片 SHA-256、当前剧本/提纲/导演计划/节拍、模型输入片和画面证据绑定。无音轨（对白未核证），不推断未提供的参考图身份，不把模型片的 2 fps 输入时间当原片秒数或精确切点。模型可能遗漏快速动作、方向、场景和身份；未证实或相反结果没有建议范围。用户核对证据后仍通过原有手工输入和确认登记，发现相对于确认节拍顺序的反序或重叠时，仅提示核对、不自动重排。候选不自动填区间、不自动采用、不改变锁定/声轨/原片。

仅提供 Linux x64 的**可选实验运行器**，Windows 和其他平台保留全部手工/切点流程。不会自动下载模型、使用 GPU、访问网络 API 或账号额度。官方固定运行库与权重字节已核对；当前云CPU三次真实测试均超时，完整模型回应尚未得到验证，更未通过真实同次多镜生成/中文剧情质量验收。公开动作诊断不能替代制作素材的人审，其他 CPU 上也可能超过180秒。若无完整有效结构回应，只提示失败并保留手工流程，无推测候选。

手工从官方发布下载并校验、解压/放置下列三个文件/目录（不随软件安装包分发）：

- [llama.cpp b13844 Linux CPU archive](https://github.com/ggml-org/llama.cpp/releases/tag/b13844)，官方文件 llama-b13844-bin-ubuntu-x64.tar.gz，SHA-256 156fcaa670d7232719d14be624fffa1e0d02423435722278b88413ae7e0d55b8。在选择的模型目录中保留完整 llama-b13844/ 子目录。
- [Qwen 官方固定 Apache-2.0 模型快照](https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/tree/52d6c8ffea26cc873ac5ad116f8631268d7eb503)，将 Qwen3VL-2B-Instruct-Q4_K_M.gguf 和 mmproj-Qwen3VL-2B-Instruct-Q8_0.gguf 放在同一模型目录、运行库子目录旁边。权重约 1.55 GB，程序逐文件核确 SHA-256 及大小，运行前在私有预览暂存区复制核验，不加载任意用户命令或其他运行库。运行器不继承账户环境，实际运行与预检均开启官方 --offline 模式并仅提供固定本地模型/视频路径；这不等同于操作系统级网络隔离。使用系统 /usr/bin/ffmpeg、/usr/bin/ffprobe、/usr/bin/prlimit，最多4 CPU线程、7GiB地址空间、180秒模型推理，独立进程组取消，销毁临时样本和副本。需至少约1.7 GB额外可用临时磁盘和3.5 GiB可用内存；这不是速度、内存或语义质量保证。
- GGUF 官方哈希：语言 089d75c52f4b7ffc56ba998ffc50aae89fcafc755f9e7208aacca281dca6c2ae；视觉 f9a68fabba69c3b81e153367b2c7521030b0fa8bb0de400c9599c8e6725f9c82。其他版本/模型未核证，不自动降级或选择替代。
