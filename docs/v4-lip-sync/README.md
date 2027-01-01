# F14 • 本地单人镜头、多语言口型候选

剪辑 → 多语言可移植交付 → 选择已有真实配音的语种 → 展开「语种画面与本地口型」→ 生成。先播放候选核对人物、语言、首尾口型及声画，再选「本地口型候选（本次交付）」并导出。默认保留原片；可同时为多种语言生成，不自动采用，不写工程、原片或台词，关闭工程后会话候选失效。导出包沿用该语种已批准的 PCM，不混入模型音轨；清单记录生成镜像、代码版本及实际媒体依据。仅差异像素绝不证明说话正确。

**真实运行先决条件**：Linux、可用的本机 rootless Podman（/usr/bin/podman）、NVIDIA GPU 及已配置的 NVIDIA CDI、能运行官方 MuseTalk 1.5 的已审核离线镜像。Windows、macOS、无 GPU 或未配置镜像时保留人工回片功能。程序不自行装 Podman、不拉镜像或模型、不上传或付费。渲染成功不能替代实际口型质量验收。

## 安装者准备（不是程序自动执行的步骤）

1. 采用已核实来源的 Python 3.10 / PyTorch 2.0.1 + CUDA、FFmpeg/ffprobe、可正常导入的 [官方依赖及模型安装说明](https://github.com/TMElyralab/MuseTalk/tree/69963839c0cdb66f63a6530c98a329dc3015138b#installation)。在可信的 Linux CUDA 容器环境内安装依赖，按官方版本安装 mmcv 2.0.1、mmdet 3.1.0、mmpose 1.1.0（另需 mmengine 与 chumpy）。保持能执行 python3、ffmpeg 的 PATH。镜像和权重不随 AIVORA 分发。
2. 在镜像内的 **/opt/MuseTalk** 放置完整、干净的 [固定版源码](https://github.com/TMElyralab/MuseTalk/tree/69963839c0cdb66f63a6530c98a329dc3015138b)；指令等价于上游 `python3 -m scripts.inference` 的 [1.5 normal 路径](https://github.com/TMElyralab/MuseTalk/blob/69963839c0cdb66f63a6530c98a329dc3015138b/inference.sh)。整个已构建镜像的 SHA256 image ID 为本地信任根，应用还校验 inference.py SHA256。不要使用来源不明的镜像/权重。
3. 在镜像里预装并核验 1.5 UNet 与 JSON、SD VAE、Whisper tiny、DWPose、面部分割与 ResNet，以及 `musetalk/utils/face_detection/detection/sfd/s3fd.pth`（缺失时上游尝试下载；运行容器一律无网络）。先用单人自有素材、官方 normal 模式离线验证。训练和示例视频不是随意可再分发的资产。
4. 在启动 AIVORA 的环境中设置 `AIVORA_V4_MUSETALK_IMAGE=sha256:<64位十六进制>`。这是本地 Podman image ID，不是浮动 tag、URL 或仓库 manifest digest。可用 `podman --remote=false image inspect --format '{{.ID}}' <自己构建并核准的本地镜像名>` 查 64 位 ID，环境变量前加 sha256:。应用只运行已存在的该 ID，固定参数、禁网、只读根、仅挂载私有别名视频和 WAV；不共享用户工程、账号密钥或宿主 home。
5. [商业使用说明以及第三方权利](https://github.com/TMElyralab/MuseTalk/blob/69963839c0cdb66f63a6530c98a329dc3015138b/README.md#commercial-use-faq) 与 [NOTICE](https://github.com/TMElyralab/MuseTalk/blob/69963839c0cdb66f63a6530c98a329dc3015138b/NOTICE)：官方代码/权重许可不解决 HDTF 训练集及第三方检查点权利，部署者应独立核实。只处理已获授权的影像与声音。

## 当前边界与实测要求

* 24、25、30 的整数帧率（上游音频编码器会将 fps 转 int，分数率直接拒绝）；2 帧至 15 秒，最大 1920×1080 像素数，8 位 SDR YUV420p，同画幅、逐帧方形像素且无显示矩阵，单人单说话角色、无变速、叠化、遮罩或活跃原对白。检测不到脸、多人同框、显著不连续、声音与帧数不匹配、不产生实际原始人脸像素变化均拒绝；模型不证明身份或语言。
* 软件精确截取已用源帧，按原时间位置合成目标语言真实 48 kHz 配音。全零音频不运行推理；无声帧保留输入画面。禁止模型通过倒放循环、复制、延长、加速或补帧满足时长。动作快、侧脸/遮挡、动画或非写实人脸可能无法检测；失败时保留原片。
* 实机验收：在授权单人正面/侧面说话素材上分别生成中、英文。核对两语种画面、爆破音闭唇、嘴形及身份，首尾和静音不漂移，邻镜和另一个语种不变、导出配音 PCM 保持一致。验证缺 GPU、许可证未清、格式拒绝、取消、重新打开及换配音后的旧票据失效。合同替身仅检验软件运行与声画时钟，不证明 GPU 成片质量。
