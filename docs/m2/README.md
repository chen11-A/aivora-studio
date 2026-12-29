# M2 · 用现有条件开始创作

以 [M1](../m1/README.md) 的 [651c1a7](https://github.com/chen11-A/aivora-studio/commit/651c1a702e9f4f6ece7ea4d4375d7e5c99b696b5) 为基线，统一在 develop 开发。2026-12-26。

目标是让没有账号、只有文字助手或已有多个连接的作者，都能把剧本排成可编辑的节奏试片。已有作品可以从上次工作处继续。只在当前任务需要时说明缺口，保留手动选择，外发和收费另行批准。临时画面须标明用途，不能当成正式交付。

00 维护范围和总表。01 负责代码整合，A 管作品，B 管连接与执行，C 管创作依据，F 管界面与续编。02 负责独立验收准备，03 核对公开资料。每项代码以链接追溯，同一提交可覆盖多条要求。

本轮包含原 58 项中的 11 项、3 个新增核查项、4 项接入条件和 2 项跨阶段交付。已合入待验 18 项，本阶段已合入待验 2 项。未构建、未测试、未调用真实账号。M3、M4 接续开发，M5 统一出包，M6 统一验收。

## 实施总表

| 编号 | 主责 | 状态 | 本阶段的处置与边界 | 依据 |
|---|---|---|---|---|
| R19 | 01-B | 已合入待验 | 保存、登录和刷新只给建议。勾选确认后才补仍为空的用途，手选与明确停用保持不变。可搜索账号目录和筛选读图声明。 | [3626501](https://github.com/chen11-A/aivora-studio/commit/36265014cda2791df3ad7072958129d2b8528f44) / [eee9c0f](https://github.com/chen11-A/aivora-studio/commit/eee9c0fdabe379305a1859a7a38b797f3fedd8f4) / [62a9190](https://github.com/chen11-A/aivora-studio/commit/62a919019bc53d6c5e29fd27a4bcae154d2d17bb) |
| R20 | 01-B | 已合入待验 | 界面、准备、派发和重试按已核目录判断。手填名或本地推荐不能直接放行。旧 API 连接需先刷新目录。 | [3626501](https://github.com/chen11-A/aivora-studio/commit/36265014cda2791df3ad7072958129d2b8528f44) / [eee9c0f](https://github.com/chen11-A/aivora-studio/commit/eee9c0fdabe379305a1859a7a38b797f3fedd8f4) / [62a9190](https://github.com/chen11-A/aivora-studio/commit/62a919019bc53d6c5e29fd27a4bcae154d2d17bb) |
| R24 | 01-B | 已合入待验 | 按连接和能力退避，区别提交前取消、停止等待和远端状态。xAI 查单不重发，已成功但缺金额的原任务可逐笔人工暂记。 | [8d47268](https://github.com/chen11-A/aivora-studio/commit/8d47268404e586d82209e03e2d8517b140d89da1) / [37cb06e](https://github.com/chen11-A/aivora-studio/commit/37cb06e5e3c80081ded91414855fd75647248675) / [8e246fe](https://github.com/chen11-A/aivora-studio/commit/8e246feaea58a22aa84e6c606da191a9357135c1) / [d408d34](https://github.com/chen11-A/aivora-studio/commit/d408d34bc72b5b2551630157c417f8b15f502bdf) |
| R25 | 01-A | 已合入待验 | 打开工程时不自动修复错绑，异常数据另走显式恢复。未来版本只读提示及库外完整副本，不能在旧程序里编辑。 | [2b75362](https://github.com/chen11-A/aivora-studio/commit/2b753621861eef166ddf66d5f9d47ec33c66fedf) / [9289f96](https://github.com/chen11-A/aivora-studio/commit/9289f96d238b0182e8d6f0f1ca79e73dfa66256a) |
| R26 | 01-A | 已合入待验 | 恢复前展示缺失与冲突，另存副本，旧外发许可不可用。 | [2b75362](https://github.com/chen11-A/aivora-studio/commit/2b753621861eef166ddf66d5f9d47ec33c66fedf) / [9289f96](https://github.com/chen11-A/aivora-studio/commit/9289f96d238b0182e8d6f0f1ca79e73dfa66256a) |
| R27 | 01-A | 已合入待验 | 技能清单和冲突说明保留，导入后需显式启用。 | [2b75362](https://github.com/chen11-A/aivora-studio/commit/2b753621861eef166ddf66d5f9d47ec33c66fedf) |
| R28 | 01-F | 已合入待验 | 统一命名，作品库增加从旧目录显式找回副本。 | [2b75362](https://github.com/chen11-A/aivora-studio/commit/2b753621861eef166ddf66d5f9d47ec33c66fedf) / [c427507](https://github.com/chen11-A/aivora-studio/commit/c427507394d499d32d20ea0fab6a94724adf710b) |
| R29 | 01-F | 已合入待验 | 保留帮助中的示例和独立练习副本，按作品身份区分同名作品。 | [c427507](https://github.com/chen11-A/aivora-studio/commit/c427507394d499d32d20ea0fab6a94724adf710b) |
| R33 | 01-A | 已合入待验 | 切换作品后按打开会话区分进度及迟到结果，重置相关界面状态。同毫秒回写和旧回调仍要集中复验。 | [c427507](https://github.com/chen11-A/aivora-studio/commit/c427507394d499d32d20ea0fab6a94724adf710b) / [966ab52](https://github.com/chen11-A/aivora-studio/commit/966ab52e4b253b09405020eeff0a56112f32fee7) |
| R34 | 01-F | 已合入待验 | 区分本机预演、线上样片、API 费用和会员看图用量。缺少在线助手可从本地拆镜开始。 | [3626501](https://github.com/chen11-A/aivora-studio/commit/36265014cda2791df3ad7072958129d2b8528f44) / [eee9c0f](https://github.com/chen11-A/aivora-studio/commit/eee9c0fdabe379305a1859a7a38b797f3fedd8f4) / [37cb06e](https://github.com/chen11-A/aivora-studio/commit/37cb06e5e3c80081ded91414855fd75647248675) / [966ab52](https://github.com/chen11-A/aivora-studio/commit/966ab52e4b253b09405020eeff0a56112f32fee7) |
| R47 | 01-F | 已合入待验 | 新建可选故事、图片或视频。续编复用集、镜、播放位置和分集缩放，恢复过程与主动操作的优先级待验。 | [c427507](https://github.com/chen11-A/aivora-studio/commit/c427507394d499d32d20ea0fab6a94724adf710b) / [966ab52](https://github.com/chen11-A/aivora-studio/commit/966ab52e4b253b09405020eeff0a56112f32fee7) |
| N08 | 01-B | 已合入待验 | 共享任务资格判定。可查目录来源、时间、缺口及不可选原因。按本次授权区分文字、图片输入和生成。 | [3626501](https://github.com/chen11-A/aivora-studio/commit/36265014cda2791df3ad7072958129d2b8528f44) / [eee9c0f](https://github.com/chen11-A/aivora-studio/commit/eee9c0fdabe379305a1859a7a38b797f3fedd8f4) / [37cb06e](https://github.com/chen11-A/aivora-studio/commit/37cb06e5e3c80081ded91414855fd75647248675) |
| N09 | 01-F | 已合入待验 | 整集或单镜只补未锁空镜。图卡标注台词和时长，未被改动或引用时可整批撤回。正式导出和自动外发拦截可追溯占位素材。 | [562d558](https://github.com/chen11-A/aivora-studio/commit/562d558cc1ccb446269db8a70909ef70535d19d2) |
| N10 | 01-F | 已合入待验 | 原镜说明缺口，支持本机导入、临时板、静帧推拉预演和手动交接。预演不替换采用版。 | [562d558](https://github.com/chen11-A/aivora-studio/commit/562d558cc1ccb446269db8a70909ef70535d19d2) |
| C01 | 01-B | 已合入待验 | 旧 Grok 不接新发，仅允许退出和原授权追溯已受理任务。ChatGPT 文字和读图分别核对。 | [3626501](https://github.com/chen11-A/aivora-studio/commit/36265014cda2791df3ad7072958129d2b8528f44) / [eee9c0f](https://github.com/chen11-A/aivora-studio/commit/eee9c0fdabe379305a1859a7a38b797f3fedd8f4) / [37cb06e](https://github.com/chen11-A/aivora-studio/commit/37cb06e5e3c80081ded91414855fd75647248675) |
| C02 | 01-F | 已合入待验 | 以现有连接安排用途，仅确认勾选空位。缺能力可在原镜导入、补图卡或试运镜。 | [3626501](https://github.com/chen11-A/aivora-studio/commit/36265014cda2791df3ad7072958129d2b8528f44) / [eee9c0f](https://github.com/chen11-A/aivora-studio/commit/eee9c0fdabe379305a1859a7a38b797f3fedd8f4) / [562d558](https://github.com/chen11-A/aivora-studio/commit/562d558cc1ccb446269db8a70909ef70535d19d2) / [966ab52](https://github.com/chen11-A/aivora-studio/commit/966ab52e4b253b09405020eeff0a56112f32fee7) |
| C03 | 01-B | 已合入待验 | 可选 xAI 独立 API，接文本、生图、单图编辑、文生或单首帧视频。仅对匹配的成功媒体任务提供费用核对。实账号及高级输入组合未验。 | [3626501](https://github.com/chen11-A/aivora-studio/commit/36265014cda2791df3ad7072958129d2b8528f44) / [14baf34](https://github.com/chen11-A/aivora-studio/commit/14baf34c4dc5f2bb19d8eed5f8726219fbe3e7f6) / [8e246fe](https://github.com/chen11-A/aivora-studio/commit/8e246feaea58a22aa84e6c606da191a9357135c1) / [d408d34](https://github.com/chen11-A/aivora-studio/commit/d408d34bc72b5b2551630157c417f8b15f502bdf) |
| C04 | 01-B | 已合入待验 | 未核准的会员通道不开放新请求，保留已有授权退出、门禁和旧单追溯。真实准入待核。 | [3626501](https://github.com/chen11-A/aivora-studio/commit/36265014cda2791df3ad7072958129d2b8528f44) / [eee9c0f](https://github.com/chen11-A/aivora-studio/commit/eee9c0fdabe379305a1859a7a38b797f3fedd8f4) |
| F01 | 01-C | 本阶段已合入待验 | 复用素材导入和试听，角色声线锁关联参考音频内容。旧音频锁失效可解除重选。逐镜依赖与实发素材交给 M3。 | [5e97e03](https://github.com/chen11-A/aivora-studio/commit/5e97e030a8ba76b5513dc0adc284c7c8483d035d) / [9a02995](https://github.com/chen11-A/aivora-studio/commit/9a02995415775e1bf4354797080ba219d66c99a5) / [72e277d](https://github.com/chen11-A/aivora-studio/commit/72e277dce50a98f33b45abd0b7649e659eb7f5eb) |
| F03 | 01-B | 本阶段已合入待验 | 按集记录剧本、风格、样片、预算意向和终片。样片限已采用的单镜。引用变化需复核，确认不产生付款授权。M3 补整套制作单。 | [5e97e03](https://github.com/chen11-A/aivora-studio/commit/5e97e030a8ba76b5513dc0adc284c7c8483d035d) / [9a02995](https://github.com/chen11-A/aivora-studio/commit/9a02995415775e1bf4354797080ba219d66c99a5) |

## 原始目标与验收条件

以下保留原计划中的历史依据和未来判据。历史回放不能替代本阶段验收。逐项记录候选包、操作条件、结果、证据和未覆盖项后才能决定是否关闭。

| 需求与入口 | 来源及原方案 | 必查条件和证据 |
|---|---|---|
| R19 · U02 ChatGPT 登录后无法起步　`main/auth/auth-manager.ts` | 历史 · 已做目录刷新和保留手选。可见模型经登录目录与资格筛选，未发现固定只列三个的上限。 ce17c91。拟改 核准登录与账号目录，展示可见、可选、不可用原因，空路由先建议 | **原标准** · 按授权加载可见目录，补空白并处理流式终态。保留人工选择。**本版解释** 登录、保存、刷新、取消仅预览空槽建议。作者勾选确认后才写入选中空槽。已停用及手选用途不动。 **T19** · 空、半满、全满三种配置分别重登、刷新、取消和勾选，未确认写入零项。另测换账号、有图输入与纯文目录、流式未完成及过期。 目录来源、可用原因、请求终态。待统一验收 |
| R20 · U02 手输名称让界面和派发不一致　`main/jobs/locked-model-availability.ts` | 历史 · RC2 排队中移除旧模型，旧计划及重试零发送，重选新模型后仅模拟一次。 70bf6b9。拟改 目录同源，手填和推荐只作待核，覆盖重试 | **原标准** · 同一目录驱动展示、准备、派发与重试，过期要求重选。 **T20** · 移除选中模型后等队、重试与重选，旧模型零新增请求。 批准、实际模型、请求数。待统一验收 |
| R24 · U06 限流、取消和费用口径分散　`main/jobs/provider-rate-limiter.ts` | 历史 · 图片与视频排队、队首取消已有实现记录。 部分。拟改 按来源和能力限流，区分本地取消、远端撤销与未核账 | **原标准** · 区分本地停止和远端取消，按供应商与能力限流，未知费用单列。 **T24** · 提交前取消、受理后取消、限流退避和超时，未知成本保留。 队列转换及对账凭据。待统一验收 |
| R25 · U11 重开项目改变绑定　`main/storage/project-store.ts` | 历史 · 未知版本拒绝写入。尚缺未来版本只读解释及完整副本恢复。 部分。拟改 只读打开与显式修复分开，提供未来版本安全路径 | **原标准** · 日常打开不做业务修复。未来版本只读并允许复制。 **T25** · 正常、未来、损坏、旧库四类重复打开，原件无业务修改。 前后绑定摘要、备份位置。待统一验收 |
| R26 · U11 恢复副本不完整　`main/storage/project-archive.ts` | 历史 · 普通恢复会检查缺失、错误哈希与异常引用。救援模式有显式提醒。 部分。拟改 恢复先列丢失与 ID 重映射，恢复副本不带可用授权 | **原标准** · 恢复核对媒体、撤销与 ID 映射，覆盖空库和同库。 **T26** · 同库、空库、大文件、嵌套素材、撤销与未结账恢复。 恢复清单和重开结果。待统一验收 |
| R27 · U11 备份漏自定义技能　`main/storage/archive-skill-manifest.ts` | 历史 · 自定义技能和启用状态已有选择性备份。 部分。拟改 归档技能、启用槽、版本和缺依赖提示，过滤密钥 | **原标准** · 备份列明模板、版本和依赖，不带本机密钥。 **T27** · 跨机导入两次，检查重名、依赖、未授权激活和敏感字段。 归档清单与冲突处理。待统一验收 |
| R28 · U01 可新建但无法再找到作品　`main/storage/project-folder-name.ts` | 历史 · 点前缀作品可发现，部分旧临时目录命名仍需恢复入口。 部分。拟改 统一命名规则和旧目录找回 | **原标准** · 创建、扫描、迁移和恢复对名称限制一致。 **T28** · 空白、点开头、合法长名、旧临时名走创建、发现、恢复。 路径与作品 ID 对照。待统一验收 |
| R29 · U01 示例占用首页并按片名命中用户作品　`renderer/features/home/ProjectHome.tsx` | 历史 · 首页示例主入口已移除。帮助内只读预览和独立练习副本已有记录。 30b0f12。拟改 保留帮助内只读示例，复用时创建独立练习副本 | **原标准** · 移至帮助只读预览。练习副本独立 ID，保留已有作品。 **T29** · 已有同名《晚照书店》，新开、预览及复制，同名原作零变化。 前后项目 ID、首页截图。待统一验收 |
| R33 · U01 切换作品后迟到的结果覆盖界面　`renderer/store/studio-session.ts` | 历史 · 已有会话隔离及延迟写回保护。 36dd8b3。拟改 所有异步回调带作品会话和版本，迟到结果归原作 | **原标准** · 所有回调校验作品会话与版本，旧结果留在原作。 **T33** · 切作品期间返回保存、渲染、资产和任务结果，当前界面不跳转。 会话 ID 和双库差异。待统一验收 |
| R34 · U02 配置过多，草稿费用不清楚　`renderer/features/models/ModelOverview.tsx` | 历史 · 首屏已按任务简化。RC2 假服务 4 秒 360p/720p 显示 $0.10/$0.28，仅为历史估算。 ce17c91 7f130c8 70bf6b9。拟改 按任务显示能力和费用，区分试播、试片、在线样片 | **原标准** · 按创作动作补能力。区分本地播放、导出预览、在线生成。 **T34** · 纯文、仅视频、已有多连接、离线四类开工，零强制补 Key，草稿费用可见。 首屏路径、必填项、真实执行方。待统一验收 |
| R47 · U01 开工与续编入口欠清晰　`renderer/store/resume-playhead.ts` | 历史 · 多作品续编、删镜回退已有桌面证据。 30b0f12。拟改 按作品恢复现场，用户主动选择优先 | **原标准** · 用户可选择起点，恢复上次集、镜、游标与缩放。 **T47** · 两作品、删镜、启动恢复中主动改位置，重开核集、镜、缩放和游标。 重开前后状态。待统一验收 |
| N08 · 01-B 能力证据与透明选择　U02 · R19/20/34 | 目录、推荐、手填及实测混用，存在自动补空路径。统一用途判定，单独列文本、看图、生图、视频输入槽和音频。旧绑定保留，建议仅预览。 | **TN08** 登录、刷新、保存、取消均不暗改，采纳只改勾选项。交全入口与实际派发对照 |
| N09 · 01-F 零素材也能排节奏　U01/03 · R34/45/47 | 现有拆镜不会给每镜配画，手工单镜可加临时板。新增只补未锁空镜的临时图卡，显示台词、时长和明确占位标记，一次撤回。 | **TN09** 三镜含已有图、空镜及锁定缺件，只有空镜新增。解锁补全后可播，占位禁止正式交付和自动上传。交前后镜头清单 |
| N10 · 01-F 缺能力的下一步　U02/07 · R19/22/34 | 无结构化原因，静帧模式可能仍展示已选视频。按原因提供导入、图卡、现有图推拉或可选交接，不把改工艺当成切版。 | **TN10** 从同一镜尝试三条返回路径，选区和输入不丢，预演可见，批准前零外发。交操作录像 |
| C01 · 01-B | M1，R13/19、N01/02。核对登录合法用途、身份与授权代次 | 同一安装连续三次重登核对应用注册标识稳定，换身份旧授权失效。用已获准的账号与受限账号分别验证。未授权时不显示可派发，切账号旧目录和批准不能再用。旧 Grok 路由、排队和重试均零发送，仍能退出且已受理任务不丢失 |
| C02 · 01-F | M2，R20/34、N08/10。连接卡、任务筛选、回原镜 | 零配置、仅文、仅图、仅视频、已有多连接、过期六类。保存与刷新不改路由，明确确认后只改勾选项 |
| C03 · 01-B · 独立可选增量 | M2–M3，R10/11/12/20/24。新增 xAI API 能力，复用队列及凭据库 | 文、图、视频分别记录目录和真实证据。延时、撤回、费用未知及重复确认无多发。无外发授权则明确留待验证 |
| C04 · 01-B | M2，R13/19。其他官方登录先验证注册与适用场景 | 仅获准应用显示有效登录。覆盖桌面回调、换号和安全库失败。Key 与授权端点绑定，跨域重定向不得携带凭据。撤销后清缓存、复核队列和在途，拒绝旧凭据重放 |
| F01 · M2–M3 · 01-C | U04、R16/51、N14、C05。导入或按许可生成角色和场景候选，试听并锁定角色声线。按实体、版本和场次列出实际拟用的参考槽，D 负责检验输入 | 六句两角色一场景。换 A 的定妆只标记依赖镜，B 独立镜不变。锁定镜不被覆盖，新旧依赖冲突须复核。缺槽不能静默丢参考，取消不外发 |
| F03 · M1–M3 · 01-B | U06、R10/12、N02/03/11、P05。五类决定独立存版本与范围，F 展示差异，C 追溯依赖，A 持久化 | 认可风格、样片不新增整批请求。改声音、裁点或费用身份时旧批准失效。打开第 1 集方案不写生产状态，第 2 集不变。六镜三种收费单位逐项展示，余额不足不借用别的渠道，手动网页积分标待核 |

## 交接到统一版本

本阶段源码止于 [d408d34](https://github.com/chen11-A/aivora-studio/commit/d408d34bc72b5b2551630157c417f8b15f502bdf)。相对基线共有 16 个涉及 src 的提交，修改 130 个文件，包含测试源码。源码树为 `1ba35de4537c6c956118ea5c5bdb86f0807c7505`。此后只更新文档。原 58 个 R 编号里，M1 涉及 20 个，M2 新涉及 11 个，共 31 个，含 R50 的部分范围。未验收的条目不计关闭。

### 两条起步路径

1. 没有账号时，在作品库选故事、图片或视频。文字走本地拆镜，作者可手改，分镜只给未锁定的空镜补节奏卡。用现有图片在原镜试推拉，再返回原来的选版。临时画面仅用于预演。
2. 只有文字账号时，先看目录和可用用途，勾选主创助手。文字提案确认后回到同一分镜流程。读图须有相应能力和本次输入授权。需要真实视频时，作者可以导入素材、选择已有的合格 API，或明确选择外部交接。不会因缺少其他模型要求一次填完所有连接。

### 需要重点复查的边界

- 01-A 和 01-F 复查同 ID 重开、同毫秒异步回写和恢复副本。时间轴缩放另存于 EditorTimeline，游标用 resume-playhead。未来库只保全并提示兼容性，旧客户端不能编辑未来格式。
- 01-B 复查旧连接刷新、账号切换和目录过期。目录中没有证据的推荐名先保留配置。xAI API 独立可选，高级多关键帧不在本阶段。查单冷却仅在当前进程有效，重启后必须按原单找回，禁止补发。人工核账是本地暂记，不能作服务商确认实付的凭证。
- 01-C 和 01-D 在 M3 续接第一个可审的逐镜制作单。单镜样片认可不能批准整批。读写时复核声线参考音频和样片，未持续监控每张造型图。外部改码后丢失来源链的占位画面仍需复核。
- 02 的[统一验收清单](acceptance.md)包含两条路径、三个样本、六种连接状态、每项正反例与证据要求。M6 逐项填写结果，真实授权、实际生成与离线验证分开记录。03 只提供公开依据。
