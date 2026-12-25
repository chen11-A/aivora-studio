# 三轮研究与新增能力覆盖台账

基线 `0a3b29b`；本文件为实施中台账，不是验收结论。原 R01–R50 保持不变，以 `progress.csv` 为准。研究原型、静态代码和竞品资料均不等于当前产品端到端通过；真实服务、账单和真人盲评未经授权或缺环境时单列待验。源码和入口随并行修改继续核对。原审查 A1 与下表“自主研发工单 A1”不是同一编号。

## 八个覆盖维度

| 维度 | 当前代码/入口线索 | 当前状态与缺口 | 原项或增补 | 验证及证据 |
|---|---|---|---|---|
| H01 视觉规范 | `src/main/skills/production-sheets.ts`；制作单/分镜 | 作品/场/镜不可变规范版本与菜单入口已实现，归档及组件测试通过；跨范围继承、影响分析与生成审片同源尚未完成 | R38，R51 | 待构造跨版本变更与生成/审片同源测试；第三轮 storyboard、codeaudit |
| H02 空间档案 | `src/shared/spatial-camera-axis.ts`；空间舞台 | 沙盘轴线已区分未知/未见反转/冲突并提示核对实际画面；场景档案、例外与 2.5D/3D/生成画面区别仍待落实 | R48，R52 | `pnpm test src/main/media/spatial-3d-stage.test.ts`；八镜门轴、遮挡与有意越轴产品路径待测；round3/storyboard.md |
| H03 入出态和知情 | `src/main/skills/continuity-supervisor.ts`；分镜/连戏检查 | 部分规则；首帧门/手/铃的显式待核与哈希绑定已做隔离队列测试；跨集持有、身体手别、知情与时序未端到端验收 | R35、R36，R53 | round2/baseline-replay.json 为基线失败；转手、归还、空镜、闪回、谎言待集成测试 |
| H04 镜头关系 | `src/main/skills/continuity-supervisor.ts`、`src/shared/seam-continuity-audit.ts`；分镜 | 部分规则；反打/插入/跳时的独立约束和例外依据待实现 | R36、R37，R54 | 正反打、连续动作、转场、例外及缺证据测试待做 |
| H05 参考消费 | `src/main/providers/comfy-worker-adapter.ts`、`colab/aivora_worker.py`；模型生成 | Worker 已拒绝未知输入与不支持的参考模板（8 项 Python 测试）；桌面未知能力时阻断并提示重选；扩展 Worker 握手、四级证据与实际消费未完成 | R22 | `python -m unittest colab.test_aivora_worker`；`implementation/worker-contract-replay.py`：真实 TS 请求、Python 校验及首帧节点图；GPU 队列模拟 |
| H06 裁后审片 | `src/main/media/visual-review-service.ts`、`contact-sheet.ts`；视觉复核 | 红蓝裁段、对白和强刷反例已修复并回归；调色、合成、最终成片和音轨完整审片仍待完成 | R41 | `pnpm test src/main/media/visual-review-cropped.test.ts`；`implementation/h06-replay/after-reconciled.log`；原始 verification 证据只读 |
| H07 局部返工 | `src/main/storage/upstream-seam-invalidation.ts`、`src/main/skills/proposal-snapshot.ts`；分镜/导演提案 | 局部失效和提案基线为部分实现；明确引用、文字/接缝疑似与未分类已列，选镜候选、报价、撤销及发布冻结未闭环 | R09、R32、R33，R55 | round2 六镜、round3 八镜为不同样本；待产品真实路径与重启验证 |
| H08 运动与摄影机 | `src/main/media/export-segment.ts`；分镜/导出 | 静态图与视频走不同分支；不能声称默认必然双推。运动执行者、素材原运动与批准合同待落实 | R37、R41、R48，R56 | 标尺视频及静帧解码、授权叠加和一帧误差待测；round3/codeaudit.md |

## 增补工作项（依赖与负责人暂列主审，实施前结合原项协调）

| 编号 | 优先级 | 缺口与依赖 | 负责人 / 状态 |
|---|---|---|---|
| R51 | P1 | 作品/场/镜视觉规范及版本传播；依赖 R38、资产版本 | 工程恢复子代理，实施中；生成/审片接线待完成 |
| R52 | P1 | 场景空间档案、证据未知与预览类型；依赖 R48 | 主审，待实施 |
| R53 | P1 | 跨集事实、知情与入出态出处；依赖 R35、R36 | 工程恢复子代理，部分实施：作者手工事实/修订及分支时序投影、计划检查和发前复核已隔离测试；角色知情推断、实际画面、跨分支及桌面端到端仍待验 |
| R54 | P1 | 镜头关系与有意例外；依赖 R36、R37、R52 | 主审，待实施 |
| R55 | P1 | 局部返工影响、保留与冻结版本闭环；依赖 R09、R32、R33 | 编辑子代理，部分实施：选镜范围与接缝参考批准已定向测试；真实桌面返工、字幕、撤销及费用待验 |
| R56 | P1 | 运动执行者、已有运动及叠加授权；依赖 R41、R48 | 主审，待实施 |
| R57 | P1（用户流程最高优先） | 跨页面选区、项目助手与一致的命令提案；依赖 R33、R38、R55 | 主审与模型子代理，实施中：剪辑反馈与两轮文本讨论在隔离 Electron/模拟服务验证，未知请求不重发；纯回答与可选提案分离已隔离测试，最新桌面、邻镜整场 A/B、完整采用撤销及真实供应商待验 |

## 自主研发 18 项工单对照（非原审查同名编号）

| 工单 | 对照及待验 |
|---|---|
| A1 声音签核 | R17/R18，部分修复；T01 实际模式切换与冷/热缓存待完整验证 |
| A2 技能迁移 | R27，待实施；T02 待测 |
| A3 前期检查 | R38、R57，入口与未评估状态待核；T12 待测 |
| B1 选区命令 | R33、R57，待实施；T04/T10 待测 |
| B2 影响预览 | R55，待实施；T03 待测 |
| B3 差异撤销 | R09、R55，部分实施；T04 待测 |
| B4 局部返修界面 | R32、R55，待实施；T08 待测 |
| C1 技能注册 | R27、R38，待实施；技能权限与样例待测 |
| C2 项目助手 | R57，待实施；对话/按钮/快捷命令作用域待测 |
| C3 持久任务 | R01、R11、R24，部分实施；T07 与故障断点待测 |
| C4 授权成本 | R10–R12、R24，部分实施；未知报价与外发清单待测 |
| D1 跨集事件 | R35、R36、R53，手工事件、修订与分支投影部分接入；T05 桌面端到端待测 |
| D2 资产多版本 | R05、R27、R55，部分实施；固定/跟随/派生待测 |
| D3 整场预演 | R45、R46、R52、R54，待实施；T06 待测 |
| D4 帧级意见 | R40、R41、R55、R57，本地时间点反馈及模拟 AI 讨论部分接入；区间、实际帧复核和 T09 待测 |
| E1 能力路由 | R19–R24，部分实施；输入消费与实际权益待测 |
| E2 审片移交 | R26、R27、R40、R41，待实施；T10/T11 与目标客户端待测 |
| E3 私有技能库 | R27、R38、R57，待实施；隐私、权限与版本回退待测 |

T01–T12 的完整输入和停止条件以 `docs/AIVORA-研发工单与验收.md` 为准；不得因本表简写降低验收。T01–T12 均须在当前集成版本逐条复测并在本表或关联阶段记录中登记，旧报告仅作证据。横屏实验片铃声为 16.1/17.1 秒，与竖屏设计时间码不同；合成样片只验证工程行为。

第四轮候选：`discovery/round4/make_seams.py` 与 `results.json` 仅为独立合成构造；接触可能中途丢失，需在实际裁后动作范围抽样，遮挡标未知，不得视为现版缺陷或已验收。

H06 补充复测：`implementation/h06-replay/sampling/results.json` 使用实际九帧生成与 FFmpeg 解码；61–63 帧短故障九宫格与正常片一致，54–65 帧故障抽中 58。当前审片摘要已标明抽样和未逐帧检查；已增加裁后源片原速人工复核入口并通过组件测试；密集筛查、逐帧与真实窗口复核仍待实现，不将抽样结果当作通过或触发付费返工。

## 第五至十一轮交接与验收

按 `artifacts/aivora-50/rounds-05-11.md` 接收，具体报告尚在研究中；不等待研究阻塞已授权实施。模拟、离线、真实产品、真实模型及真人盲评分开记录；后续新增编号从 R58 起顺延。

| 轮次 | 接收 | 当前开发验收 / 依赖 |
|---|---|---|
| 05 导演表演叙事 | 已接收 `discovery/round5/report.md`；独立实拍和剪辑对照 | R15、R35、R37、R41、R45；合成层循环跳变 519→520 帧的产品定位及正常硬切反例待验；无真人盲评结论 |
| 06 智能体与模型 | 已接收 `discovery/round6/report.md`；固定基线九题离线规则 | R14/R15 重复句须保留句 ID、出处和次序；导演到队列当前版本待补反例。R19–R24、R38、R57 及真实权益待验 |
| 07 审片与补救 | 已接收 `discovery/round7/report.md`；三帧和误导窗为独立离线实验 | R41/H06；离线采样已复测，覆盖缺口、人工复核及声音不清除视觉问题待验 |
| 08 声音导演 | 已接收 `discovery/round8/report.md`，AAC 解码音桥差 16 帧 | R14、R17、R18、R40；相对导演事件偏移与多语/抢话字幕、最终混音及真人试听待验 |
| 09 创作体验 | 已接收 `discovery/round9/report.md`；源 25fps 与成片 30fps 反例 | R07–R09、R30–R34、R40、R47、R57；帧基准、真实撤销及新手评估待验 |
| 10 连载规模成本 | 已接收 `discovery/round10/report.md`、`initial.json`、`check.cjs` | R20 过期模型与 R26 缺失引用：固定旧基线结果，当前集成版正在隔离复验；3/100 集样片音轨比视频长 0.2 秒，需查末端 PTS/有意尾音；合成规模与真实制作分列 |
| 11 观众体验 | 已接收 `discovery/round11/report.md`；六组模拟流程、虚拟设备播放 | R41/R45/R47；反馈绑定裁后版本、短回顾防剧透待产品验收。参与者 0，观众理解与质量结论待验 |

第五轮 R41 验收候选：独立初剪内部循环在 519→520 帧突变，连续底片修复后全帧灰度差 35.58→1.63；按 `discovery/round5/report.md` 验证产品合成层边界定位 ±1 帧并排除正常硬切。该独立样片不证明 AIVORA 存在该缺陷，当前产品路径待复测。

首帧真实网页实验增补：两个生成首帧中门开合、手掌接触和铜铃挂载对象分别存在偏差；所测图片与纠偏仅为该网页/模型实验，Veo 付费视频未提交。H03/H05 需分别记录关键起态、接触和道具挂载，错误或未核实不得自动发送付费视频；修正后复核关联项和接缝。具体产品验收与供方实测待完成。

## 第十二轮新增真机证据

已收到 `discovery/round12`：同首帧 4 秒/6 秒视频在门与人物动作上不同；新面板可能重置模型和报价。R12/R22 需按实际模型、时长、报价、首帧绑定并发送前重验；R40/R41/H07 的遮挡、动效、铃声不可按旧视频帧号复用。研究侧报告两次使用共 10 点；本开发任务未发起付费请求，当前产品与实际计费待验。

H03 首帧核验首轮：作者逐项确认与首帧实际字节摘要绑定；缺项及同路径替换的模拟付费请求为零。此仅覆盖明确识别的条件，遮挡、真实画面理解、其他隐含条件与窗口验收仍待测。

第十二轮追加现场反例：`verification/flow-entry/probe.json` 显示下载归入文案与实际采用不一致，R32 已分派当前版本验证；`verification/flow-door/audio-measurement.json` 对 24fps 原片/30fps 试片记录 68ms 音频 PTS 缺口及约83ms相对滞后，R17/R18/R41 将隔离复验冷热缓存、正式/试片和播放器；未证明所有播放器表现。原始证据只读。

第十二轮遮挡/接缝补充：`discovery/round12/compare.mp4` 为独立三屏对照，entry 第50–55帧人物衣服区域灰阶差修正后约1.36–1.45；R41 产品成片回归要求该样本逐帧<3且标识仍在。`seam.mp4` 的门开角倒退与动作相位重选仅为独立样片；换素材不得沿用旧门扇轨迹或遮罩，产品路径与人审待验。

Flow 音频当前集成复测：`implementation/flow-replay/flow-door/audio-measurement.json` 复现68ms PTS缺口；响度标准化前补齐输入时间戳、输出按样本计时后，`flow-audio-continuity.test.ts` 对两条素材试片/正式片及冷热缓存通过，`after-clock-door/audio-measurement.json` 的五段相对视频偏差均约15.2ms、音频帧 PTS 无缺口；实际播放器听审及更多素材待验。


第十二轮桌面接缝增补（R22/R41/R55/R57，待验）：`verification/letter-lab/` 的原始桌面证据显示，用户要求移除悬浮信件，导出接续包仍包含被否决的后镜入点作尾帧；尚未提交 Google。需区分补中间、替前、替后及批准/排除参考，包和实际请求一致，切镜校验版本并清除旧附件；保留正常插镜。用户反馈需持久绑定版本、源帧、成片时码、相邻镜头，反馈与供应商指令分离；本地提案、预览、明确采纳/撤销和费用确认待实现与真实桌面验收。网页通过系统浏览器由人操作，不视为官方 API。原证据只读，复验另存。

## Highest-priority creator workflow: letter-lab

User priority update: from paused playback or selection, submit a shot-specific concern; show evidence actually available, adjacent shots and source/version/time, and explicitly identify missing information. Present minimal local changes and optional generation, estimated or unknown cost, and affected shots before action. Compare the candidate with both adjacent cuts and the existing sound; keep unrelated shots, audio and episode-level SRT consistent; explicit adopt/reject/undo and restart recovery. Never send media or incur charges implicitly. 3D is optional for spatial and camera/action previsualization; external Flow is an optional channel, not a claimed API or credential source. `verification/letter-lab/验收记录.md` and `wan-zhao-reading.zip` are read-only inputs; the old overlay and the SRT substitute both fail the required physical paper action. Original clip `discovery/round12/bookshop-flow.mp4`; shot 3→4 at 18.40s. Product/Electron-path and real-AI acceptance pending.

Assigned: editing agent owns approved/excluded seam references and local comparison; models agent assesses explicit, budget-visible AI invocation with text evidence; integration lead owns cross-cutting persistence, export/audio and acceptance. Research workflow handoff remains pending; no payment authorized.

## Round 13: isolated product replay, pending acceptance

Restored project warning occupied a fixed grid row and blocked storyboard interaction (`discovery/round13/restored-block.png`, `trace.txt`); editing agent is repairing and testing all warning combinations. Restored seam pack/drop directories pointed to the original project: recovery agent is isolating and freezing them. Existing feedback was concatenated into a prompt instead of answered; model agent is replacing this with an explicit text-only AI proposal and honest unavailable/unknown states. The 3D preview contained a generic book prop, not demonstrated paper-contact action; reference path does not establish service consumption. The current SRT must be reviewed separately on candidate change.

The existing clean footage does not sustain a four-second hand-and-letter track (`discovery/round13/cuts.jpg`). Candidate creative path: prefer changing shot 4 to a hand close-up with paper corner, contact and extraction, then cut to the existing reaction; this is a proposal, not footage that already exists. `verification/product-route/probe.json` is a local preflight, not a real generation. A stale spatial bake could still resolve an old guide image; plan, confirmation and dispatch must reject it with zero external calls. Third-party video capabilities, durations and actual response must be verified per provider; no silent truncation or reused rejected history.

2026-12-25 frozen desktop replay: `implementation/letter-desktop/replay.cjs`, main SHA-256 `9A5FB1FC0AA6DF89DC9C3ED3B9025F50B92A296231902C8015F11E9F5C795F90`, restored original letter-lab ZIP to a new workspace. Recovery warning remained visible, shot 4 was clickable, a paused feedback item persisted through application restart with take, media hash, adjacent shots and time; `result.json`, `saved.png`, `reopened.png`. This validates local recording only, not AI understanding, candidate generation, sound A/B or adoption/undo.

Round13 `finaltest/step4.js` additionally demonstrates that applying a text-only provider leaves a previous provider and retired video model selected, without confirmation; no real request or charge. Route ownership and retained capabilities require explicit display and selection. Fresh/stale spatial plan hashes matched in the older build; model agent is testing plan/confirmation/dispatch rejection with actual references.

Frozen integrated Electron replay `implementation/letter-integration/replay.cjs` (main SHA-256 `A7152074837EF501463CE4318B625D7E3590638FB4CAAA6CF26A15DCDD93687A`): restored original ZIP in a new workspace, retained warning, selected shot 4, saved paused feedback with media digest, explicitly selected it into storyboard text input, and reopened. `result.json` records A/B default [audible, muted], B [muted, audible], none [muted, muted]; both stopped at 4.000 s with loop false. No AI request was sent. This is not acceptance of multi-turn AI, new paper action, whole-scene mix, final SRT, adoption/undo or real supplier.

R08/R32 locked-native-audio: `implementation/locked-audio-desktop/replay.cjs`, frozen main SHA-256 `A41B1ADDF0D3259D8EE8087116A9903BBC7E236B06698CFC341881DABA47E4E2`, restores the original letter ZIP into an isolated workspace. Version A → keep original audio while selecting B → Ctrl+Z → Ctrl+Y → restart asserts selected take, native-audio enablement, preserved source and trim all match their respective before/after snapshots (`result.json`). These two letter clips share the same source audio; separate editing-agent tests use different synthetic frequencies and real FFmpeg. Does not establish final whole-scene mix acceptance.

Independent research A41 recheck: `discovery/round13/a41/measurement.json` verifies locked-audio adoption, undo, redo, restart and decoded final export with both original matching audio and an imported 997 Hz different-audio control. A separate ordinary storyboard “import video” path adopted a new file immediately; `test-beforeImport.json` and `test-imported.json` preserve the observation. Editing agent is checking user-visible action semantics and candidate-only behavior where adoption was not explicitly requested.

Authorized Google output local evaluation: source file was explicitly provided for isolated local testing; no credentials/configuration were read and no external request was made. `implementation/omni-local-evaluation/probe.json` records 360×640, 24 fps, 72 frames, AAC; `flow-candidate/probe.json` records simulated inbox detection → candidate without replacing previous selection → explicit local adoption → reopen → 30 fps 90-frame FFmpeg preview decode, followed by restoration of the old take. `contact.jpg` samples seven frames and shows a hand turning pages and paper; it does not establish the required physical contact throughout, source identity or continuity with neighboring shots. The test uses a synthetic single-shot project, not the original bookshop project, and is not real supplier cost verification. Lower-level explicit normal import still auto-adopts; its user-facing semantics are under review.

`implementation/spatial-rebake-a715/result.json`: isolated Electron and localhost worker verify 35→85 mm rebake changes frame and motion-video hashes and yields runnable new plans; replacing the first-frame bytes at the same path invalidates old approval and yields zero POST, with a separate successful localhost POST control. This verifies local protocol and stale-input protection, not real vendor consumption or artistic adherence.

`discovery/round13/omni/run.cjs` reports the real 3-second sample being adopted into a 4-second shot through the older ordinary import path, leaving a quiet/frozen tail in a product export; editing agent is addressing selection and export coverage. The sample's camera, illumination and hand direction differ from surrounding footage and it is not approved as final.

Hardware probe: `implementation/encoder-probe-current-4.json` was produced by the application's actual two-frame FFmpeg probe, including the CPU fallback; it records NVENC required API 13.1 vs available 12.1, QSV session failure and libx264 selected. Export advanced options now expose actual per-encoder failure diagnostics and the CPU fallback; no driver or system installation was changed. `pnpm test src/main/media/hw-encoder-diagnostics.test.ts` passes. Device conditions can change; a fresh probe is needed after changes.

`implementation/feedback-desktop-968-c/result.json`: frozen 968B Electron in isolated workspace and localhost-only simulated text service. Two user-confirmed feedback turns persist through restart; a third dispatched request with simulated network loss remains unknown after restart and the identical request produces no additional POST. The preview distinguishes A/B take IDs and hashes and identifies absent configured episode SRT. This is not real vendor inference, visual understanding or billing verification. Multi-turn approval, candidate comparison and downstream adoption must still be exercised together on the current integrated build.

R34 priority update: coordinating conversation owns model-center simplification and Google video-only routing; this development thread must not edit those shared modules concurrently. Scope is GPT primary creative work and separately verified capabilities, dedicated Google video connection (other explicitly configured general-purpose providers remain available), local 3D and import without a third account, external collection optional. Integration must independently check that visual review, translation and BGM do not send to a provider without an explicit, accurately described choice. No real configuration or paid call is authorized here.

R34 auxiliary entry audit found existing subtitle translation could use Gemini, visual review could upload sampled frames, and BGM picked the first Gemini/Lyria provider. The initial interpretation that all Gemini auxiliary usage must be disabled was corrected: only a connection marked video-only is restricted; other explicitly configured general-purpose usage remains possible. The coordinating agent owns approval and policy changes; routing declarations are not evidence of actual provider usage. Changes and real UI/IPC verification remain pending.


R34 boundary correction from coordinating thread: isolate only connections explicitly marked `purpose: video-only`; do not categorically disable the `gemini-official` protocol or disturb other expressly configured general-purpose usage. Coordinating agent `actualmodel` exclusively owns auxiliary services and policy changes; this thread will independently verify them. OpenAI ChatGPT subscription login supports image input but not the Images generation tool under the cited preview limitations; actual entitlements remain subject to verification.

`implementation/spatial-scene-desktop/replay.cjs` and `result.json`: frozen isolated Electron, restored bookshop ZIP, unbound shot 4 → new local scene → import self-contained `.gltf` → save/reopen, and confirm shot-to-scene asset plus asset path persisted. The success message reports `.gltf` accurately. This is a scene-import workflow, not a paper/hand 3D action or proof a video model used the preview.

Research `discovery/round13/r34-e62/{run.log,guard.json}` independently validates 15 no-cloud model-center cases and the frozen E62 desktop path: unbound shot scene creation/import persists only on the target shot; the real 3-second sample enters as an unselected candidate and adoption into the 4-second shot is blocked, without changing six selections. The sample is not approved for final picture, and external calls/auxiliary entrypoints were not covered.

R40 ownership update: coordinating thread released the auxiliary modules after its policy changes; this thread now owns subtitle translation and review UI integration. Translation still has no safe final-time SRT output yet; implementation against finalized cue IDs/times and FFmpeg validation is in progress. The coordinating thread retains model center, ChatGPT catalog, single-shot input disclosure and music UI ownership.

Upstream handoff: development `implementation/letter-upstream-plan-i3c6A5/probe.json` and independent research `discovery/round13/handoff/close.json` compare the bookshop shot with/without previous selected take. Source 25fps frame 79 at the 3.20s outpoint is sampled, and with explicit approval its image bytes reach a fake Worker POST. The unbound 3D guide was not sent; rejected source hash was absent. Research also exposed an incorrect face/eye prompt injected into a no-face hand/letter close-up; editing agent is repairing target-specific prompt generation. None of these simulated calls proves remote model use or a seamless final cut.

Focus prompt follow-up: `implementation/letter-upstream-plan-Ze0iQk/probe.json`, produced by `letter-focus-plan-ab.cjs`, replays the actual isolated ZIP for no-reference and approved prior-outpoint modes. Both fake adapter requests avoid forced facial/eye constraints in the explicit hand/letter/no-face close-up; the prior-frame bytes match the locked digest, native ambience is preserved in the prompt and the rejected candidate digest is absent. All requests were intercepted locally and deliberately failed; desktop confirmation and real model output remain pending.

R40 update superseding the earlier in-progress note: the final timeline cue-ID/time based translation path now has real isolated FFmpeg/FFprobe subtitle mux and extraction checks. `implementation/r40-letter/run-1798204981034/report.json` uses the isolated bookshop ZIP, rebinds its stale SRT, exercises an explicitly reviewed unknown-cost test-stub ledger entry and retries, then decodes the actual output. This is not a real supplier or invoice check; frozen Electron and customer editing-client verification remain pending. Formal acceptance remains open.

H07 / R08: `implementation/letter-slow-preserved-xTmL8n/probe.json` covers an explicitly slowed 3-second candidate over a 4-second slot and independent original audio, using backend operations in an isolated project. Decoded 17–24-second audio matches, but `contact.png` shows a location/camera discontinuity. Desktop atomic audio/timing adoption and actual coherent hand/letter action remain open; synthetic audio equality does not prove visual continuity.

Independent frozen Electron focus/confirmation replay `discovery/round13/handoff-v2/{confirm-A.png,confirm-B.png,close.json,sound.json,subjects.json}`: no-reference plan states text-only; approved upstream frame shows one image and SHA prefix 7ac52e9c; both cancellations create zero tasks. Hand/letter medium, close and extreme close shots avoid eye/face locks; face close-up retains them. An object-only tea-cup counterexample still describes the focus as unknown and injects an on-screen person; assigned for repair. No external dispatch was tested.

H02/R48 axis counterexample: a camera facing away from both actors was classified as `conflict` by the existing projection because negative depth was clamped. A regression was added before the fix; the focused original bridge/axis test now returns `unknown` for behind-camera actors or a degenerate camera and still covers normal/crossed cases (`spatial-axis-focused.log`, 1 passed / 3 skipped). Full `spatial-3d-stage.test.ts` currently gives 3 passed / 1 failed because its asset-GC step expects the R05 cleanup currently blocked for safety; this is not a full spatial pass. Camera-front checks do not determine occlusion, framing, generated-picture truth, or approved exceptions.

H01 follow-up: generation-time and current inherited visual specification are now distinguished in review preview, submitted prompt and saved result; a spec change after approval invalidates the pending action before the simulated provider POST. The specialist reported real FFmpeg nine-frame and storage tests passing; isolated Electron product entry is still being checked. Unknown generation-time spec is disclosed, never inferred as matching. Real supplier output remains unverified.

H08 investigation: video segments do not use the still-image zoompan branch; current dynamic effects and fixed reframing must be distinguished. A version-bound motion declaration and explicit approval for genuinely dynamic overlays is under implementation; no claim is made that default video always receives a second push.

H01 isolated desktop follow-up: `implementation/h01-desktop/result-2.json` verifies project/scene/shot specification entry and save, old material's unknown generation-version disclosure, and blocking an approval after the project spec changes with zero local-stub POST. The first replay exposed a close button outside the viewport; the panel now uses a window-level portal and the failed result was retained. This is not a real visual-provider or generated-picture acceptance.

Research pause (user direction): the new 3D/spatial and prompt integration observations are to be researched as a whole before further product changes. Editing agent paused the latest prompt-audit work without reverting `performance-contract.ts`, `shot-focus.ts`, `performance-sheet.ts`, `performance-sheet-profiles.ts`, `shot-mutations.ts`, `plan-builder.ts`; `performance-subject-conflict.test.ts` had two initial failures and the later WIP has not been rerun. These changes are not accepted and must not be represented as a validated final build. The research thread will provide the integrated conclusion; other independent work continues.

Scope clarification: H08 motion/camera product changes may overlap the newly requested unified 3D/prompt research, so these are also paused pending its conclusion. Existing WIP, including migration 041, motion-review shared/store/bridge, export/preview integrity checks and `MotionReviewPanel.tsx`, is preserved and not accepted. An initial real FFmpeg test passed video/fixed-crop, unapproved block, approval/reopen and changed-trim invalidation; the still-image control first failed due to the test retaining a video selection and was being corrected. No Electron or complete delivery-route acceptance has been established.

R58 (new, P0 investigation; owner: models agent): the existing desktop shared-asset import path may overwrite same-named assets and lacks the new MCP-specific path checks. This is an inspection finding awaiting isolated reproduction, not yet a confirmed failure. Preserve existing assets and test path/link/directory identity; do not bypass R05's safety block. Tracking is also in `progress.csv`.

## Round 14 unified research handoff — review only

`discovery/round14/report.md`, `evidence.md`, `metrics.json` and `review.html` document isolated desktop snapshot 06C4353C, without real provider calls or new final footage. The research distinguishes flat photo/backdrop, paired relative-depth surface, imported true mesh, and a camera-facing actor card; the last is not a rotatable 3D performer. It separately observes a baked first-frame image present in the actual local adapter payload despite a misleading disclosure, stale baked references after world replacement/removal, and contradictory motion/framing text. Camera-change stale blocking from earlier integration does not prove the world-change case safe. These are research observations against the stated snapshot, not proof of current integrated-version behavior; source/identity, exact sent inputs, world/camera version, conflicting direction and first/last-frame choices require unified investigation and subsequent end-to-end verification. User explicitly directed no piecemeal product modification pending the integrated research conclusion. Existing prompt and H08 WIP remains paused and unaccepted. Do not use mock provider, geometry prototype or old footage as proof of a coherent generated letter shot.

Paused prompt WIP observation only: current `pnpm exec vitest run src/main/skills/performance-subject-conflict.test.ts --reporter=dot` passed 1 file / 2 tests (`prompt-wip-observation.log`) after the earlier failed run. This is not approval of the incomplete WIP or the 11-case real-product acceptance; user has explicitly paused product integration pending the unified 3D/prompt study.
