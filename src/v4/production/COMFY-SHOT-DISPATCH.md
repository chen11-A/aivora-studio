# 当前导演镜头的本地 ComfyUI 后台桥接

`prepareShotComfy(repo, instance, {shotId, referenceSlots:[{candidateId,nodeId}], workflow, outputNodeId, guide?:{nodeId,range:{startFrame,endFrame},width,height}}, tools, signal?)` 只允许当前已采用导演镜头、未锁定、已采用的该镜头参考身份。显式批准的数字回环实例与官方审核 API 工作流节点范围沿用 Comfy 模块；不接受任意外部路径、网址、插件、云端节点，不下载模型。参考图片真实 SHA、图像类型及实际绑定槽位；如选择动态舞台指导，后端从当前真实项目舞台/时间轴导出整个已选单镜头区间，逐帧取样、编码、验证，导入真实控制 MP4，注册到受管素材，并把 stageGuideBasis、帧区间、选定画幅与摘要绑定到请求。准备指令没有网络调用，不把单张首帧冒充视频控制。要求该区间与镜头计划时长一致；目前仅已有当前时间线/舞台关联的镜头可导出控制，不假造未关联的 3D 场次/模型能力。局部准备会创建一份受管控制素材，不自动放入时间线。

`dispatchShotComfy(repo, job, deps)` 必须由本次后端准备对象且明确批准 job ID。调用现有本地官方适配器，只向一致可信数字回环实例提交实际图/视频。派发前本地全局 ComfyLedger 持久化精确已批准 graph/binding/目标和最小工程关联，无媒体字节或绝对路径；工程任务记录本地请求 ID。独立模型目录、节点和真实输入连线验证沿用 Comfy 官方审核范围。只创建一次原生 /prompt，不因出错、取消或未知状态自动重提。模型存在不等于 GPU 运行、实际视频运动跟随或生产质量验证。

`recoverShotComfy(repo, requestId, deps)` 工程关闭/重开后读取原批准 graph、本地账本及对应工程任务，只查原任务原生 ID/历史。若受理回执丢失，按现有 adapter 对预存 ID 和完整图校验，不猜 ID、不重发 POST。如果实际回片解码、导入/持久化失败，账本保持可恢复的非终态，后续仅重新查询/下载同一已知回片；工程成功保存实际候选及 bytes 后才在账本进入终态。回片类型、SHA、CFR 实测时长校验 (与已批准计划相差不超过一个实际输出帧)，媒体仍为候选。旧 take 不覆盖，不自动采用。已知过期/取消等待中的晚回片标 staleReason，核心拒绝直接采用；在当前回片后改变 3D 舞台或时间轴，采用前再核对保存的 stageGuideBasis。实际选中源文件内容变化仍需媒体验证，舞台控制是空间/时间参考，不代表模型确保动作完全一致。

`cancelShotComfy(repo, requestId, deps)` 仅针对该账本已受理的原生任务，按正式 targeted cancel；未明确历史中断不宣称取消成功，不调用全局 interrupt。

实际测试：真环回 TCP HTTP mock + 真实 PNG、实际逐帧渲染 stage control MP4 + 独立返回 MP4、实际 SQLite；批准失败零调用，分别上传两个真实摘要一致字节；模拟导入失败后重开原 ledger/project，恢复同一回片一次 POST，不覆盖采用；舞台变化使旧回片不可直接采用，迟到 stale 返回留痕，原生取消精确任务 ID。未启动真实 ComfyUI/GPU、下载模型或请求任何外部付费服务。不开放生产 UI 自动派发；本地用户需准备可信实例/权重并明确审核实际 workflow+请求后才允许使用。
