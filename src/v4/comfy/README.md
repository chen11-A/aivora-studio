# v4 可选本地 ComfyUI Worker（真实本地 HTTP 协议测试）

本模块不安装 ComfyUI、不下载模型或插件、不运行 Shell，不提供通用代理，也不使用云端/付费节点。接入只面向用户明确认可的本机 ComfyUI 实例，需用户自己准备可信实例和合法模型权重。不会把任意本地服务的 200、设备清单或模型文件名当作生成可用证明。

## 官方依据及范围

- [官方 ComfyUI Server API](https://docs.comfy.org/development/comfyui-server/comms_routes)、[server.py](https://github.com/Comfy-Org/ComfyUI/blob/master/server.py)：system_stats、object_info、upload/image（实际保存 multipart 字节到 input）、prompt（返回原生 prompt ID）、history/{id}、queue、view，及目前官方实现的 /api/jobs/{job_id}/cancel。用户明确的请求与唯一任务 ID 是副作用边界。取消定向接口若未支持，不回退到旧版本可能影响其他用户任务的全局 /interrupt 或清队列。
- [Wan2.1 VACE 官方工作流](https://docs.comfy.org/tutorials/video/wan/vace)、[nodes_wan.py](https://github.com/Comfy-Org/ComfyUI/blob/master/comfy_extras/nodes_wan.py)、[nodes_video.py](https://github.com/Comfy-Org/ComfyUI/blob/master/comfy_extras/nodes_video.py)：控制视频确实进入 LoadVideo.file → GetVideoComponents.images → WanVaceToVideo.control_video，参考图独立为 LoadImage.image → WanVaceToVideo.reference_image，再检查 VACE positive/negative/latent 输出进入实际下游 KSampler，且图最终连接到获准的 SaveVideo。没有这些节点与实际连线、模型选择不可用、控制强度为零或用首帧假扮控制视频，一律拒绝。VACE 模式是视觉参考/控制，不承诺精准轨迹或实际运动质量。直接控制链依据实际指导 MP4 解码帧数、帧率与工作流 `length`、`CreateVideo.fps` 核对时序：`length` 必须恰好等于指导帧数，满足 VACE 原生 4n+1 帧、单批次；输出 fps 必须匹配指导片，或直接读取同一 `GetVideoComponents` 的 fps 槽位。若有参考图，原生 `trim_latent` 必须驱动 `TrimVideoLatent`。不许工作流隐式截断、补帧或改速。AIVORA 可明确准备只供生成的 0–3 个尾部保持帧；回片必须按生成帧数、帧率、时长与零起点实际解码核实，完整回片入库但采用区间不含这些尾帧。见[镜头桥接](../production/COMFY-SHOT-DISPATCH.md)。
- 当前官方 [V3 IO schema](https://github.com/Comfy-Org/ComfyUI/blob/master/comfy_api/latest/_io.py) 的 SaveVideo 提供 COMFY_DYNAMICCOMBO_V3 与点号嵌套输入，本实现依据实际 object_info 中选项展开 format.codec（及可用的 auto encoding），亦可识别旧式已安装的明确 format/codec 下拉。只支持明确 MP4/H264 或 auto 输出。图片路径支持经过审核的基础本地 checkpoint/CLIP/KSampler/VAEDecode/SaveImage，以及显式 LoadImage → VAEEncode → KSampler 的图像引用，不冒充其它 ControlNet/预处理能力。
- 只接受 API prompt JSON（节点 class_type/inputs，不是 UI 画布 JSON），仅审核过的官方核心节点和实际 python_module 元数据，不支持额外输出或未连接节点、任意自定义插件、远程节点、文件/脚本执行节点、任意 URL。模型选择必须是实际 object_info 中已列出的 .safetensors 权重。对本地 Worker 的信任包括该进程、其模型目录和已安装环境；节点声明不能证明恶意插件绝不存在。用户更换本地实例应更新批准版本。

## API 与实际执行

1. TrustedComfyInstance 只接受显式批准的 http://127.0.0.1:PORT 或 http://[::1]:PORT 和实例 ID/版本；每次请求前后核对当前批准实例。直接 Node HTTP TCP 数字地址，无 DNS、Cookie、代理、重定向或外网地址。
2. inspectComfy(instance,deps) 获取系统设备、版本、审核范围内 object_info；返回 metadata-only。不同版本和缺失节点必须按实际目录处理，不据显存估算声称模型可运行。
3. prepareComfyJob(instance,target,attemptId,apiWorkflow,bindings,outputNodeId) 绑定工程及源修订、工作流、真实引用 assetId/sha256/类型、绑定节点、输出节点及批准实例到唯一摘要。LoadImage.image 和 LoadVideo.file 使用 __AIVORA_INPUT__ 显式占位，后台只能解析本次获准的不可变项目素材。每个模型、节点输入/输出类型、图关系按此实例已安装的 object_info 校验。
4. submitComfyJob(job,deps) 要求 exact approvedJobId、当前目标及素材 basis、同一实例，先只读检查和实际 FFprobe/哈希验证，之后才持久化本地任务保留；每个素材用 /upload/image 上传完整真实字节（没有图片化或自动转码），用 /view?type=input 对本任务上传文件回读、核对长度和 SHA。单个和总素材限制 64 MiB，不自动降低质量。只调用一次 /prompt，使用账本中的预先生成 UUID 并保存真实返回 ID；不隐式换模型、重试或清理别人的文件，导出前缀由 Job 摘要生成，原 JSON 文件路径不直接传给输出节点。
5. pollComfyJob(job,deps) 可由已保存的 PreparedComfyJob 和本地 SQLite 账本在重开后查单。验证 history/queue 中原生 ID 与**完整提交图**一致，指定输出节点唯一且文件名为本任务前缀、type=output、无子目录或任意路径。只下载该文件（128 MiB 上限），实际 FFprobe 单图/CFR 视频解码及 SHA，返回 candidate 或 stale；不更新用户所选 take。未知响应不再派发，丢失 POST 回执仅通过预存 ID 读已知队列或历史。如果旧 Worker 忽略自定义 prompt ID 且回执丢失，没有权威关联，保持未知不重派。取消 cancelComfyJob 仅针对已接受、归属本请求的真实 ID，原生历史明确中断才称 cancelled；失败或未知时不触发全局停止。
6. 上传素材保存于用户明确认可的本地 Worker 输入目录，回片保留于 Worker 输出目录；本模块不会自动删除/覆盖服务器文件。实际回片仅候选，须由主工程媒体管线导入、审片和明确采用。重开查单所需 PreparedComfyJob 不含素材字节或文件路径，但调用方需持有经批准的原工作流/绑定信息。

## 实测与未验收

测试使用真正 TCP 环回 HTTP mock 服务、实际 SQLite 文件及真实 FFmpeg 合成 PNG/MP4，包含 192 帧/24fps 被 81 帧/16fps 工作流截断、短片补帧、同帧数错帧率、4n+1 不符、错误参考裁切的拒绝，以及 81 帧/16fps 同时序真实 MP4 正例，验证 HTTP 请求、multipart 内容 SHA、独立视频/图引用节点连线、Queue/History 全图一致性、一次 POST、重开与丢失回执、当前及旧式节点 schema、错误/缺失模型、回环端口/重定向/超时、错误输出路径/历史、陈旧源修订和精确任务取消。未启动 ComfyUI、真实 GPU、实际模型权重或生成流程；不声称当前设备可生成视频。实际模型运行、VACE 运动跟随及成片质量需要真实用户认可的本地 Worker 后另做验证。
