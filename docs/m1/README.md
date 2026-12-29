# M1 · 作品、身份、授权与原意

统一开发分支 [develop](https://github.com/chen11-A/aivora-studio/tree/develop)，起点 [601cca3](https://github.com/chen11-A/aivora-studio/commit/601cca3143de4225ca1a894382825f660d2a2a59)。[M0 保全和差异处置](../m0/README.md)记录原始快照。GitHub 只保留 main、develop 和 [58 项研究资料](https://github.com/chen11-A/aivora-studio/tree/handoff/research-58-20261226)。其余六个已合入的远端分支均已移除，main 保持原提交。

2026-12-26 · 复用待验 2，已合入待验 28。本阶段 20 个 R（含前置的 R50）、9 个 N、F03 的授权部分。补充项不重复计入原 58 项。

本轮源代码截至 [5f3059b](https://github.com/chen11-A/aivora-studio/commit/5f3059b6c35e0eae1c057621fa38beac5b394e62)。相对 601cca3 共 20 次源码提交，涉及 src 下 157 个文件，含测试源码。统计仅反映 Git 差异。M2 开拍与模型能力、M3 跨镜制作、M4 局改与交付尚待推进，M5 统一出包后再进入 M6 集中验收。

00 负责范围与进展。01 统一合入，独占共享 IPC、ConfirmJobModal、useStudioStore 与迁移排序。02 先准备验收条件，在改动整合完成、唯一版本冻结后集中验收。03 仅复核公开能力与适用条件。全部条目尚未执行本版验收，未关闭。

| 需求 | 目标与依赖 | 主责 | 源码进展 | 提交或复用依据 |
|---|---|---|---|---|
| R01 恢复任务可能重新提交活动订单 | U07 | 01-A | 复用待验 · 作品写锁、打开连接复查和预算派发抢占保留 | [601cca3](https://github.com/chen11-A/aivora-studio/commit/601cca3143de4225ca1a894382825f660d2a2a59) / [f6395b8](https://github.com/chen11-A/aivora-studio/commit/f6395b83843d685083aec42f759477fdc79eee7e) |
| R02 磁盘副本串用数据库与素材目录 | U11 | 01-A | 已合入待验 · 打开库与实际作品身份复核 | [a7cf4a5](https://github.com/chen11-A/aivora-studio/commit/a7cf4a56c65101c5cc1d98e742d593aa735031b3) |
| R03 升级失败挤掉原始备份 | U11 | 01-A | 已合入待验 · 中断时优先读取首次迁移基线 | [a7cf4a5](https://github.com/chen11-A/aivora-studio/commit/a7cf4a56c65101c5cc1d98e742d593aa735031b3) |
| R04 桌面桥接失效时内存保存 | U11 | 01-A | 已合入待验 · 桌面桥失联时限制演示回退 | [a7cf4a5](https://github.com/chen11-A/aivora-studio/commit/a7cf4a56c65101c5cc1d98e742d593aa735031b3) |
| R05 清理误删有效素材 | U11 | 01-A | 已合入待验 · 扫描不全中止，隔离项复核文件身份 | [3b0a2c3](https://github.com/chen11-A/aivora-studio/commit/3b0a2c30d63c52e4bf0331f89eed712bcb08e4ce) |
| R06 跨集镜头和配乐失联 | U04 | 01-A | 复用待验 · 保留跨集修复、全剧音轨引用检查，核对项目与配乐归属 | [601cca3](https://github.com/chen11-A/aivora-studio/commit/601cca3143de4225ca1a894382825f660d2a2a59) / [a7cf4a5](https://github.com/chen11-A/aivora-studio/commit/a7cf4a56c65101c5cc1d98e742d593aa735031b3) |
| R07 监视器和出点落在不同镜头 | U09 | 01-E | 已合入待验 · 切镜、溶解或变速更新中校验编辑目标，限制裁点和拆镜。补齐中英文逐帧键，前台声画同步待实测 | [43ccd4d](https://github.com/chen11-A/aivora-studio/commit/43ccd4deb2b1d8f6a34bd7d3900f1103d6036753) / [6c748bd](https://github.com/chen11-A/aivora-studio/commit/6c748bd287d9f7c930e583bcd202e2f376a24d29) |
| R08 重读或撤销失败仍提示成功 | U08 | 01-A | 已合入待验 · 成功回执后再记历史 | [4e4f952](https://github.com/chen11-A/aivora-studio/commit/4e4f9523386ed52af56c5f40f6a5f3f7fda6af3a) |
| R09 拆镜与撤销覆盖创作 | U08 | 01-A | 已合入待验 · 撤销前复核双段与候选，持久化最近 50 次拆镜。旧内存历史不可追溯，重做限当次会话 | [4e4f952](https://github.com/chen11-A/aivora-studio/commit/4e4f9523386ed52af56c5f40f6a5f3f7fda6af3a) / [1e9d379](https://github.com/chen11-A/aivora-studio/commit/1e9d37969de5a9c7e1525e66d3e004b78289d9d8) |
| R10 预算耗尽仍能发送 | U06 | 01-B | 已合入待验 · 付费与辅助入口复核。冻结独立于金额编辑，0 为不限额。Omni 输入总价未知，有上限或冻结时拒发 | [aa7aa98](https://github.com/chen11-A/aivora-studio/commit/aa7aa980962288662fc35a5b475ca4da504139e6) / [4fcb633](https://github.com/chen11-A/aivora-studio/commit/4fcb6332b636349022b767c8b407ec4514a93958) / [512e196](https://github.com/chen11-A/aivora-studio/commit/512e19684b49edc0264d86e71cd51b38883e7565) |
| R11 下载失败丢失远端结果 | U07 | 01-B | 已合入待验 · 原单恢复只查询，逐次核付款身份。历史无代次需原账号人工查单 | [f6395b8](https://github.com/chen11-A/aivora-studio/commit/f6395b83843d685083aec42f759477fdc79eee7e) / [aa7aa98](https://github.com/chen11-A/aivora-studio/commit/aa7aa980962288662fc35a5b475ca4da504139e6) |
| R12 排队后仍发送已失效方案 | U06 | 01-B | 已合入待验 · 版本、声音、裁点、路由及授权临发重核 | [f6395b8](https://github.com/chen11-A/aivora-studio/commit/f6395b83843d685083aec42f759477fdc79eee7e) / [f55cc57](https://github.com/chen11-A/aivora-studio/commit/f55cc57c0677dbe88885d14e33a63e2dd40debcf) |
| R13 切换服务后保留待提交密钥 | U02 | 01-B | 已合入待验 · 地址和凭据代次隔离，ChatGPT 旧版登录需重授权 | [4f56bca](https://github.com/chen11-A/aivora-studio/commit/4f56bca0f64fe2fc9de803236bb944c5cc33b203) / [f539124](https://github.com/chen11-A/aivora-studio/commit/f5391248c8a2135537a2314218e3548769405f99) |
| R14 同段问答由同一演员念完 | U09 | 01-E | 已合入待验 · 逐句绑定演员与音色。同一项目、身份和输入下复用已完成句，明确未发或拒绝的句子重新确认后再补，账本缺失、对白不符或结果未明时拦截 | [43ccd4d](https://github.com/chen11-A/aivora-studio/commit/43ccd4deb2b1d8f6a34bd7d3900f1103d6036753) / [3d9253c](https://github.com/chen11-A/aivora-studio/commit/3d9253ce8b63cf25ea9e35f3487a543a824fc656) / [17e208b](https://github.com/chen11-A/aivora-studio/commit/17e208b00728d2c980bc8368138df44850570070) / [5f3059b](https://github.com/chen11-A/aivora-studio/commit/5f3059b6c35e0eae1c057621fa38beac5b394e62) |
| R15 审片没有守住原意 | U03 | 01-C | 已合入待验 · 逐句原文、重句与拆句提案校验，改编许可独立于视觉意见 | [86caf5e](https://github.com/chen11-A/aivora-studio/commit/86caf5e0b715ac18faa4f7b97f2fd22457806018) / [3d9253c](https://github.com/chen11-A/aivora-studio/commit/3d9253ce8b63cf25ea9e35f3487a543a824fc656) |
| R16 角色引用可能指向道具 | U04 | 01-C | 已合入待验 · 类型和 ID 判定，重名、无效角色不套用首个声线 | [86caf5e](https://github.com/chen11-A/aivora-studio/commit/86caf5e0b715ac18faa4f7b97f2fd22457806018) / [3d9253c](https://github.com/chen11-A/aivora-studio/commit/3d9253ce8b63cf25ea9e35f3487a543a824fc656) |
| R17 无原声也能通过对白交付 | U10 | 01-E | 已合入待验 · 试听逐镜复核，辨别语义仍需人工 | [43ccd4d](https://github.com/chen11-A/aivora-studio/commit/43ccd4deb2b1d8f6a34bd7d3900f1103d6036753) |
| R18 未启用配音拉长原声镜头 | U09 | 01-E | 已合入待验 · 采用画面时按生效音源判定长度 | [43ccd4d](https://github.com/chen11-A/aivora-studio/commit/43ccd4deb2b1d8f6a34bd7d3900f1103d6036753) |
| R50 外部协作的写入与审计边界 | U11 | 01-A | 已合入待验 · 限定授权作品，隔离诊断与备份；仅核 M1 范围。共享库未开放能力不作放行 | [28b05e5](https://github.com/chen11-A/aivora-studio/commit/28b05e5d514a4105ea5fbc02c6f91a079ece8373) |
| R58 旧桌面共享库导入同名覆盖及路径边界待核 | U11 | 01-A | 已合入待验 · 共享库目录身份及同名显式改名 | [a7cf4a5](https://github.com/chen11-A/aivora-studio/commit/a7cf4a56c65101c5cc1d98e742d593aa735031b3) |
| N01 身份验证与注册连续性 | U02 · R13/19 | 01-B | 已合入待验 · 复用本机注册，校验签名、签发方、受众、时效、随机数与授权。跨进程刷新及真实准入仍待核 | [4f56bca](https://github.com/chen11-A/aivora-studio/commit/4f56bca0f64fe2fc9de803236bb944c5cc33b203) / [f539124](https://github.com/chen11-A/aivora-studio/commit/f5391248c8a2135537a2314218e3548769405f99) |
| N02 批准绑定付费身份 | U06 · R10/12/13 | 01-B | 已合入待验 · 凭据代次及外发范围绑定，切换后原单不跟新账号 | [4f56bca](https://github.com/chen11-A/aivora-studio/commit/4f56bca0f64fe2fc9de803236bb944c5cc33b203) / [f6395b8](https://github.com/chen11-A/aivora-studio/commit/f6395b83843d685083aec42f759477fdc79eee7e) / [4fcb633](https://github.com/chen11-A/aivora-studio/commit/4fcb6332b636349022b767c8b407ec4514a93958) |
| N03 可信审批和恢复 | U06/07 · R01/11/12 | 01-B | 已合入待验 · 单次有效计划与批次分离，中断不直接重发 | [f6395b8](https://github.com/chen11-A/aivora-studio/commit/f6395b83843d685083aec42f759477fdc79eee7e) |
| N04 附件扫描完整度 | U11 · R05/58 | 01-A | 已合入待验 · 超限、不可读及扫描中变更阻断清理 | [3b0a2c3](https://github.com/chen11-A/aivora-studio/commit/3b0a2c30d63c52e4bf0331f89eed712bcb08e4ce) |
| N05 失败意见随作品保存 | U08/11 · R08/26/55 | 01-D | 已合入待验 · 逐版意见入库，迁入可核失败。恢复项目不继承通过，未审不算通过 | [e46ebbe](https://github.com/chen11-A/aivora-studio/commit/e46ebbe14e83d41ca782259ababd285a6d52d1ea) |
| N06 换画后仍按有效声音定长 | U09 · R14/18 | 01-E | 已合入待验 · 禁用的配音不再参与换画定长 | [43ccd4d](https://github.com/chen11-A/aivora-studio/commit/43ccd4deb2b1d8f6a34bd7d3900f1103d6036753) |
| N07 技能错槽与原意追溯 | U03 · R15/37/38 | 01-C | 已合入待验 · 模板编号和摘要在执行前复核。旧自定义模板缺摘要需重选 | [3d9253c](https://github.com/chen11-A/aivora-studio/commit/3d9253ce8b63cf25ea9e35f3487a543a824fc656) |
| N14 实体归属与知情关系 | U04 · R14/16/36/53 | 01-C | 已合入待验 · 按角色 ID、讲述顺序与故事时间核对知情和出处，作者例外随证据变更失效。旧调用未传镜头和截止点时无法推断时间限制，尚未发现该旧用法对外开放 | [3d9253c](https://github.com/chen11-A/aivora-studio/commit/3d9253ce8b63cf25ea9e35f3487a543a824fc656) / [c01e2bf](https://github.com/chen11-A/aivora-studio/commit/c01e2bfe0a680fa659abbf85c4d9d5612397aa32) |
| N19 作品与外发的边界 | U06/11 · R12/13/26/50 | 01-A | 已合入待验 · 作品外发范围和单素材限制，撤回按版本重核。MCP、脱敏、辅助工具独立复核，不控制手动网页 | [28b05e5](https://github.com/chen11-A/aivora-studio/commit/28b05e5d514a4105ea5fbc02c6f91a079ece8373) / [3b0a2c3](https://github.com/chen11-A/aivora-studio/commit/3b0a2c30d63c52e4bf0331f89eed712bcb08e4ce) / [4fcb633](https://github.com/chen11-A/aivora-studio/commit/4fcb6332b636349022b767c8b407ec4514a93958) |
| F03 五类决定独立授权（M1 部分） | U06 · R10/12、N02/03/11、P05 | 01-B | 已合入待验 · 仅本阶段执行授权与创作认可分离，绑定编辑版本和费用身份。五类决定完整界面及持久化续 M2–M3 | [f6395b8](https://github.com/chen11-A/aivora-studio/commit/f6395b83843d685083aec42f759477fdc79eee7e) / [f55cc57](https://github.com/chen11-A/aivora-studio/commit/f55cc57c0677dbe88885d14e33a63e2dd40debcf) |

## 原判据与后续集中验收

保留原需求和验收编号。[02 的完整验收准备清单](acceptance.md)按同一编号回查。02 在统一候选版本记录包摘要、操作者、环境、实际结果、证据及未覆盖项。外部调用必须另核单次授权。

| 编号 | 范围与查重入口 | 原判据、反例和所需证据 |
|---|---|---|
| R01 | 统一工程写锁与派发持有人，保留旧客户端冲突提示 · `src/main/storage/project-write-lock.ts` | 增加项目写入独占与任务所有权。恢复和原队列竞争时只有一次提交。 T01 · 双实例争写，排队、发送、受理、入库四处分别强杀后恢复，清点远端请求和本地账目。 进程轨迹、受理号与账本 |
| R02 | 把库 ID、实际目录与打开连接一起复核，发现重号进入副本流程 · `src/main/storage/project-store.ts` | 打开前核对 ID、目录和已打开连接。冲突隔离，禁止清理或覆盖。 T02 · 打开原作及同 ID 冷副本，跨盘移动后再次保存和清理，冲突方零写。 原副本库与素材清单 |
| R03 | 固定升级前第一份备份，分开迁移中与已完成轮换 · `src/main/storage/migration-baseline.ts` | 固定首次升级前快照，升级完全通过后再轮换。中断可原样回滚。 T03 · 多代旧库升级中断、写满后恢复，再次升级，原备份可用。 版本号、迁移与恢复摘要 |
| R04 | 桥接中断时停写并保留最后草稿，演示环境明确标记 · `src/renderer/lib/desktop-client.ts` | 生产版桥接失败禁止编辑。仅显式演示环境可以使用内存。 T04 · 安装版打开旧作，断开桥接，编辑失败后恢复并重开，核对最后稿。 界面提示与持久记录 |
| R05 | 扫描无完整结论时停止破坏性操作，追踪附件、回收区与别名 · `src/main/storage/asset-cleanup-staging.ts` | 归并所有引用，先隔离后清理。孤立项可恢复，活跃项零误删。 T05 · 大附件、深层嵌套、不可读引用、大小写别名及临界替换，隔离后还原。 扫描原因、移动前后文件摘要 |
| R06 | 统一校验集、场、镜和跨集素材引用，异常旧库先备份 · `src/main/storage/repair-cross-episode-scenes.ts` | 建镜校验同集，删素材核全剧。已有错配备份修复。 T06 · 错场建镜、孤儿镜、第二集在用音轨删除，拒绝后两集仍可定位。 引用关系、备份和重开画面 |
| R08 | 保存回执与撤销栈同版本，迟到结果不得覆盖新稿 · `src/renderer/store/discard-failed-saves.ts` | 存储成功才提交状态。失败保留缓冲与历史，可恢复。 T08 · 延时、丢响应、再输入和跨窗写入，失败重试重开后对照。 字段差异、版本与历史 |
| R09 | 统一拆分、合并与撤销的基线比较，冲突给作者裁决 · `src/main/skills/director-proposal-merge.ts` | 按字段比较基线和改动。重启撤销全量还原，冲突只由作者决定。 T09 · 拆镜后改字幕、标题或候选再撤销，未碰字段恢复，冲突不覆盖。 双段快照与冲突选择 |
| R58 | 共享库导入核对实际路径，冲突只允许显式改名或跳过 · `src/main/storage/shared-asset-library.ts` | 隔离复现，保护已有素材并检查路径与目录身份。 T58 · 旧库同名、链接、换目录及并发，原件无覆盖且无越界。 文件清单、原件摘要和拒绝原因 |
| R10 | 覆盖正文、图、视频、声、配乐、3D、翻译和审片费用，输入也计价 · `src/main/jobs/budget-ledger.ts` | 所有收费动作统一预留。余额为零时收费提交为零。 T10 · 零余额逐入口试派发，多窗抢最后额度，仅赠金不可核实则外发为零。 逐渠道预留、实耗及未知清单 |
| R11 | 任务受理、结果下载与入库分离，恢复路径仅查询 · `src/main/jobs/image-result-recovery.ts` | 保存受理凭证，仅补下载和入库。恢复后提交合计一次。 T11 · 收到单号后断线、下载中断、重开旧批准卡，恢复不重复批准或派发。 远端单号、请求计数、文件摘要 |
| R12 | 统一单镜与批次审批的有效期、输入及计费身份，发前再核 · `src/main/jobs/plan-drift.ts` | 实际发送前复核报价、输入、暂停和许可状态，变更即重新确认。 T12 · 排队改首尾图、密钥、模型、价格或暂停，恰好到期，旧批准拒绝且未发占款释放。 批准版本及发送前后快照 |
| R13 | 隔离服务端点、用途和账号会话，失败不退明文 · `src/renderer/features/models/ProviderEditorForm.tsx` | 按接收地址和授权隔离，目的地改变时清空凭证和测试结果。 T13 · 编辑未存密钥时换地址或主体，退出重开，核对前台和落盘脱敏。 收件地址和脱敏检查单 |
| R15 | 原句和作者改编许可独立于视觉审查，缺证据留提案 · `src/main/skills/director-dialogue-gate.ts` | 独立核对原句、说话人和改编批准。冲突留在提案中。 T15 · 删句、同句换人、擅改署名、已批准改编四组，原文与版本并列。 原句 ID、说话人、批准记录 |
| R16 | 统一演员、道具与新角色来源，导入音色也按实体匹配 · `src/main/skills/director-character-identity.ts` | 角色按 ID 和类型消歧。新增人物有独立出处或作者选择。 T16 · 同名道具、两位同名演员、代词和新增角色混排，歧义不自动归人。 实体 ID 和来源证据 |
| R07 | 统一播放头、源帧、编辑目标与出点，锁定目标可见 · `src/renderer/features/editor/EditorStage.tsx` | 播放镜与编辑镜同步或明确锁定。逐帧定位只改目标。 T07 · 前台跨变速和溶解连续播放，逐帧步进，裁出点后导出，零错镜。 帧号、时码及导出对照 |
| R14 | 身份按演员 ID 和逐句绑定，断点只补失败句 · `src/main/jobs/speech-turn-plan.ts` | 逐句绑定角色和声线。换行与同段等价，错人时禁止发起相关配音。 T14 · 同段、换行问答以及同名角色，排队后换人，未确认不发送。 分句到音频映射与试听 |
| R17 | 将逐句试听与签核绑定实际成片版本，防无对白假通过 · `src/main/media/native-dialogue-gate.ts` | 有对白必须核验最终音源。纯静默镜合法通过。 T17 · 纯静音、噪声、错台词、正确对白、合法无对白各一组，同路径换声失效。 音源版本、原速试听及人工签核 |
| R18 | 按启用音源定长，预览与导出共用选择 · `src/main/media/episode-timeline-plan.ts` | 定长前选择音源。关闭配音不影响长度、字幕和避让。 T18 · 4 秒原声加禁用 9 秒配音，切换更长视频、保声、裁切和批量重导。 时间线、字幕、混音差异 |
| R50 | MCP 仅作用授权作品，所有写入走同一提案与撤销 · `src/main/mcp/local-mcp-server.ts` | 限制到选定作品，预览变更，写入复用版本校验、撤销和审计。 T50 · 选一作品，尝试越界、并发、拒绝和撤销，重开能追溯。 作品范围和审计记录 |
| N01 | 静读发现重复生成主机 ID，需核准注册复用与令牌验证链。固定本机标识，按账号和工作区隔离注册。认证失败不保存可用会话。 | TN01 登录重开、换工作区、过期和无效授权，身份不串用、不降级明文。交脱敏登录状态表 |
| N02 | 换 Key 时端点、模型及服务 ID 可能相同，旧批准能否失效待查。使用非秘密的凭据代次、账号与项目绑定费用，禁止存密钥摘要作外部 ID。 | TN02 同名换号或同一连接换 Key，旧任务零发，未发释放，原单对原账。交新旧费用轨迹 |
| N03 | job-queue.ts:153–167 缓存未命中返回传入计划，其他检查能否兜住待核。外部入口只收可信且有效的批准，内部批次也要可追源；未确认的旧单只查不发。 | TN03 单镜和批次分别在缓存失效、超时、重启、相同内容并发后拒绝越权操作，正常批准一次。交请求计数 |
| N04 | project-maintenance.ts:129–177 有 512 KiB 和遍历边界。清理预览列扫描不全的具体原因，结论不全禁止自动清除；复核移动前后的文件身份。 | TN04 大附件、超深目录和无法读取的引用指向活跃文件，零误删。交隔离和还原清单 |
| N05 | candidate-review.ts 和 CandidateReview.tsx 使用 localStorage，主进程另查 rejected。采用判断由主进程统一。按作品、镜、候选和摘要保存意见；迁移明确区分无记录与通过。 | TN05 异机恢复、重开和切版，失败版从所有入口拒绝，复审可改判；旧付费许可不继承。交重开前后对照 |
| N06 | shot-mutations.ts:442–458 读已选配音，局部未见按 audio_mode 过滤。与预览和导出复用有效音源决策，保留独立的原声轨。 | TN06 禁用长配音再采用更长视频，时长、避让、字幕和原声均正确。交时间线差异和试听 |
| N07 | 模板声明阶段多于可激活槽，旧意见未必绑定最终输入。在导入、激活、执行处核阶段和版本。对话、改编与镜头提案保留原始依据。 | TN07 错槽、删除、换版都不能送旧模板，准入模板的有效内容可核对。交请求与提案对照 |
| N14 | media-import.ts:234–280 等按名字查角色，重名有风险。剧本、声音、导入和审片共用实体 ID，区分叙事时间、讲述时间与角色知情。 | TN14 重名、左右手交接、回忆和作者批准例外不串角色。交逐句和逐镜出处 |
| N19 | 素材、声音、拼图、模板、归档与外部工具可涉及不同授权。记录作品素材来源和允许用途；预览离机文件及接收方；备份和诊断去凭据。授权变更影响旧订单。 | TN19 只授权文字不传图、音或全工程。撤回后新任务拒绝，历史记录仍可审。交最小化清单与拒绝轨迹 |
| F03 | 本阶段先把派发批准独立于风格、样片等创作决定，锁定批准来源、有效版本和实际收费身份。整套决定及差异呈现延续至 M2–M3。 | 认可风格、样片不新增整批请求。改声音、裁点或费用身份时旧批准失效。打开第 1 集方案不写生产状态，第 2 集不变。六镜三种收费单位逐项展示，余额不足不借用别的渠道，手动网页积分标待核 |
