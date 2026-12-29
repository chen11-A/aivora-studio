# R2 F14：本地多语言口型同步路线核查（2026-12-29）

状态：**研究完成，功能未实现、未通过真实模型验收**。本记录只讨论已选镜头视频与已批准语言配音的口型同步（V2V + 外部音频）；不把图生视频、姿态控制、重新生成对白或者仅换音轨称为口型同步。未下载模型、安装自定义节点、启动 GPU、调用云服务或发送项目素材。现有 Comfy 工作流保持不变。

## 官方路线核查

| 路线 | 核对结果 | 决定 |
| --- | --- | --- |
| ComfyUI 原生 Wan InfiniteTalk | [官方教程](https://docs.comfy.org/tutorials/video/wan/wan-infinitetalk) 是 I2V。其 [固定版本节点源码](https://github.com/Comfy-Org/ComfyUI/blob/cf82f2ac9899a04303c1b7cdbbfb17e5c74d0733/comfy_extras/nodes_wan.py#L1373-L1519) 中，start_image 用作固定前缀条件，previous_frames 用于已生成段的尾部运动上下文和音频偏移，不是对完整源视频逐时段重配口型的接口。 | 不作为已选镜头 V2V 方案。 |
| ComfyUI Wan2.2 S2V | [官方教程](https://docs.comfy.org/tutorials/video/wan/wan2-2-s2v) 是图像加音频；[Wan2.2 上游参数](https://github.com/Wan-Video/Wan2.2/blob/1ea34ff48f87168174e12956e200b1d908b1c5ff/generate.py) 的 pose_video 是姿态条件，不保证保留完整源镜头。 | 不把动作条件冒充 V2V 配音。 |
| ComfyUI Sync.so / Kling | [Sync.so 固定版本源码](https://github.com/Comfy-Org/ComfyUI/blob/cf82f2ac9899a04303c1b7cdbbfb17e5c74d0733/comfy_api_nodes/nodes_sync_so.py#L22-L175) 确有视频加新音频的远端节点，但会上传输入、需要云端授权并计费；[Partner 文档](https://docs.comfy.org/tutorials/partner-nodes/overview) 说明点数机制。 | 不接付费节点，不传真实素材。 |
| LTX Dub-It | [作者 Comfy 扩展](https://github.com/Lightricks/ComfyUI-LTXVideo/tree/ced6bad92b82f90028e1e1fd5a37527302550fc5) 与 [作者 pipeline](https://github.com/Lightricks/LTX-2/blob/main/packages/ltx-pipelines/src/ltx_pipelines/dubit.py) 以原视频声音作为参考，从文本生成新对白，并在后续阶段固定生成的音频；不是消费指定批准 WAV 的已验证 V2V 接口。 | 不拼接两个不同工作流来假定合同成立。 |
| MiniMax H3 | [原生教程](https://docs.comfy.org/tutorials/video/minimax/minimax-h3-native) 有视频/音频参考，不证明指定音轨逐帧重配口型；[模型许可](https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/LICENSE) 存在地域限制，涉及模型与输出使用/分发。 | 不作为通用桌面分发方案。 |

另已核实 Comfy 原生 [LoadAudio 源码](https://github.com/Comfy-Org/ComfyUI/blob/cf82f2ac9899a04303c1b7cdbbfb17e5c74d0733/comfy_extras/nodes_audio.py#L344-L405) 和 [输入上传源码](https://github.com/Comfy-Org/ComfyUI/blob/cf82f2ac9899a04303c1b7cdbbfb17e5c74d0733/server.py#L434-L508) 确有本地文件传输/读取机制。存在音频入口不代表原生 V2V 模型消费了该批准音频，不能仅凭上传成功或队列接受声明功能完成。

备选研究路线：[InfiniteTalk 作者独立实现，固定版本](https://github.com/MeiGen-AI/InfiniteTalk/tree/50aa0a94184315407a991ae804d9b58d6d311ba8) 确实包含 V2V + 音频，代码 [Apache-2.0](https://github.com/MeiGen-AI/InfiniteTalk/blob/50aa0a94184315407a991ae804d9b58d6d311ba8/LICENSE.txt)，[模型卡](https://huggingface.co/MeiGen-AI/InfiniteTalk) 也声明 Apache-2.0。它需要独立 Python/GPU、底层 Wan 模型和音频编码器，而且稀疏帧生成可能改变源视频运动；各依赖及权重许可、运行环境、输出时间和创作质量尚未验证。可另设独立验收，不是本轮原生 Comfy 的已实现功能。以上是已核对路线范围内的结论，不宣称所有第三方社区扩展均不存在。

## 现有产品合同与具体阻塞

审查基线：`41cfb96ccabdf95b813012cf68c303b90e004595`。

- `src/v4/comfy/workflow.ts` 当前只支持审查通过的视觉参考/控制视频绑定，未建立批准音频的绑定、模型消费以及结果验证合同；也没有理由开放任意节点或任意路径。
- `src/v4/production/types.ts` 的镜头素材选择是整片共用选择，不是特定语言的画面版本；不能将多语言口型候选直接写成普通已选 take。
- `src/v4/subtitles/types.ts` 与 `src/v4/subtitles/applied-voice.ts` 已有语言配音/字幕和当前声音来源检查，应沿用其批准与失效语义，而非新建平行配音机制。
- 多语言交付默认复用同一画面。不同语言口型修改后，不能继续宣称共享相同画面或复用不同语言的画面哈希；需单独建立经过批准的语言画面候选与交付依据。现阶段不改共享画面选择、不自动采纳、不覆盖原 take。

因此，本轮不添加可执行口型生成按钮、虚假 Comfy 工作流、自动换音轨、自定义节点代理或占位测试。等待一个明确可核验的本地 V2V + 批准外部音频引擎合同后再实现最小路径。

## 下一轮准入与真实验收

1. 固定引擎/模型/依赖版本及许可，证明纯本地模型路径；默认关闭，不接 partner/远端节点。先用人工合成短视频与独立测试声音完成一次真实 GPU 最小验收，不使用项目实片。
2. 单镜、单语言、明确发声对象。精确绑定选中镜头 take、裁切区间、源内容摘要、已批准配音资产与对应语言/文本修订、批准声音区间与实际 PCM 摘要、帧率与帧边界；不允许静默补全、循环、改速、重新生成声音。混音不明、多人发声不明、来源或批准过期均应先拒绝。
3. 复用现有工作流所有权/审批/持久化语义。合成 worker 协议测试以精确输入摘要和一次真实本地协议请求核验；错误项目、错误语言、过期源/声音、错误审批必须零模型请求。模拟测试只证明协议，不证明模型生成。
4. 同一真实合成源视频搭配两段不同音素的测试配音，并以仅替换音轨的版本作负对照。通过实际解码核对帧率、帧数、时间戳、音频时长及对齐；源画面保留、原 take 不变。输出若含音频应确认实际采用已批准声音，或输出静音画面并继续使用已批准音轨合成。文件存在、哈希变化或成功回执均不能独立证明口型一致。
5. 候选只在明确的语言版本中供人工审看，验证角色口型、表演、画面连续性、接缝及目标语言语音；原素材、其他语言和已批准画面不变。候选基线变化必须失效。只在独立画面身份一致并通过实际解码验证时共享画面源；不以音频变化推断画面可共享。

以上属于后续执行条件，不是已跑测试或已实现功能。独立引擎和真实模型验证不能被虚假适配层替代，也不阻塞目前其他 F14 本地取消及安全工作。
