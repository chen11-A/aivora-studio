# F06 本地剧情匹配：可选 GPU 运行与验收

分镜 → 镜头组原片 → 勾选 2–6 个已确认导演镜头 → 勾选「要求本地 Vulkan GPU」→「选择离线模型并分析剧情候选」。不勾选仍是原来的本地 CPU 实验。两种模式均不自动下载、不用账户、不联网发片、不自动剪辑。

## 离线目录

在 Linux x64、可使用 Vulkan 的主机上安装系统图形驱动、FFmpeg、FFprobe 和 prlimit。将下列文件放在所选目录中：

- 子目录 `llama-b13844/`：解开 [llama.cpp b13844](https://github.com/ggml-org/llama.cpp/releases/tag/b13844) 的 `llama-b13844-bin-ubuntu-vulkan-x64.tar.gz`；官方归档 SHA-256 为 `1f0f17f4393d4f8e8dbc59b3419dae21840c4f692bc6b8a63acdd2de97893467`。应用仅复制、校验并加载枚举的文件，不加载该包里的 RPC 插件。
- 根目录：从 [Qwen 官方固定版本](https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/tree/52d6c8ffea26cc873ac5ad116f8631268d7eb503) 取 `Qwen3VL-2B-Instruct-Q4_K_M.gguf` 和 `mmproj-Qwen3VL-2B-Instruct-Q8_0.gguf`；文件名、大小和完整 SHA 均校验，不接受同名替换或替代程序。

显式要求 GPU 时，先用已校验的 CLI 在清理环境、离线和限时条件下枚举设备。多设备选取报告剩余显存最多的一张，不尝试第二张或 CPU。将模型和视觉投影器绑定同设备，启动阶段核验所有可上载模型层、该设备的模型缓冲区及视觉后端。显存不足、日志不匹配、超时或结构化响应不完整则没有候选。这个检查不能证明每个算子都在 GPU 上执行，不能证明剧情准确。目前尚无通过的真实 GPU 质量验收；不能用语义候选替代人工登记、声学核对或剪点。

## 可复验门槛（均为本地、无 API）

- 在没有 GPU 的 Linux x64 上，将 `AIVORA_F06_VULKAN_NO_GPU_BUNDLE` 指向已解开上述运行库的父目录。执行 `pnpm exec vitest run src/v4/app/group-semantic-vulkan.test.ts`；真实程序即使以状态 0 返回「没有设备」也不得进入权重复制和推理。
- 在已准备好 GPU 的 Linux x64 上，将 `AIVORA_F06_BENCH_VIDEO` 指向 [DeepMind Perception Test](https://github.com/google-deepmind/perception_test) 的原始 `video_1580.mp4`（CC BY 4.0，SHA-256 `3650937f112216580776780a6b3bf8e11587bfe2bc526c5348128383eaec5cd1`），`AIVORA_F06_BENCH_BUNDLE` 指向含上述权重及 Vulkan 运行库的目录。执行 `pnpm exec vitest run src/v4/app/group-semantic-hardware-benchmark.test.ts`。无两个环境变量时，真实推理用例跳过，不将其计为通过。
- 从独立标注的拍手与倒水动作各取四个源帧；「正序」「交换两段但不倒放动作」「删除倒水」由同组像素构成。每次以不含线索的文件名经真实导入、SQLite、剧情服务与本地模型运行；须在正确片段内提供至少两个有序证据点，交换后报告反序，删除的动作和虚构的狗不得报匹配。任何一次结果超时、错误或未证实真实动作都不通过。单条视频是最低门槛，不是对各种剧情、身份、对白的质量评估；上线还须以未参与调试的同次多镜原片、不同拍摄条件及独立人工标注复核。

参考：[设备枚举与参数](https://github.com/ggml-org/llama.cpp/blob/b13844/common/arg.cpp)、[模型层与实际设备缓冲区](https://github.com/ggml-org/llama.cpp/blob/b13844/src/llama-model.cpp)、[视觉后端初始化](https://github.com/ggml-org/llama.cpp/blob/b13844/tools/mtmd/mtmd-subcontext.cpp)。

## Windows x64：独立资格诊断，不开放生产入口

已核验官方 `llama-b13844-bin-win-vulkan-x64.zip`，31,257,280 字节，SHA-256 `c6d1879e9a408fc00db48ab6059a3d40fab4e6b6939f051e049366747f611ad0`。其 PE 导入表需要系统 Vulkan loader (`vulkan-1.dll`)、MSVC x64 runtime 和 UCRT；归档内 LLVM OpenMP DLL 亦须核验。不会自动安装驱动或运行库。

可独立运行 `node scripts/v4-f06-windows-probe.mjs --inspect <官方zip> <解压目录>`（任意平台）校验归档及固定许可文件字节，不执行 Windows 程序。已有可靠系统驱动和运行库的真实 Windows x64 可运行 `--probe`（相同参数），只对私有目录的已核验程序执行三个固定离线参数 `--version`、`--help`、`--list-devices`。不会加载模型、启动 FFmpeg、访问账户或下载内容；不会参与常规 CI，也不改变 Linux 路径。没有设备时预检成功仍不代表 GPU 可用；列出设备也不代表实际模型帧推理成功。当前云端只完成 `--inspect`，未在 Windows 上运行原生探针。

生产开放还必须以原生 Windows 完成以下证据：1. 官方视频解码器的 FFmpeg/FFprobe 子进程在成功、取消、超时、崩溃、项目关闭情况下均回收；2. 与现有资源限制同级的进程树控制（例如 [Job Objects](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) 的 kill-on-close、创建时绑定与内存/CPU 限额；不将单次 taskkill 视为等价证据）；3. 软件配置的绝对路径媒体工具、白名单 DLL、无隐式网络/CPU 回退、真实 Windows GPU 模型和同一独立剧情盲测通过。未完成前 Windows 仍只支持手工登记与现有非模型工具。
