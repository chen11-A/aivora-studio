# Phase 2 本地技术质检

`inspectOutput(path, tools, options, signal?)` 对文件实际 SHA-256、ffprobe CFR 帧序列与 FFmpeg 完整解码做只读检查；可与渲染快照的帧数、时长、分辨率、帧率、起点相比。首个主视频/主音频轨道是本版本的检查对象，非多节目广播文件分析器。黑屏、冻结、无声通过官方 [blackdetect / freezedetect / silencedetect](https://ffmpeg.org/ffmpeg-filters.html) 滤镜元数据获取实际区间，尾部按实际解码时长闭合；默认 0.5/1/2 秒，全部可配置。导演明确批准的完整区间可用 intentionalBlack/intentionalFreezes/intentionalSilence 标记，不自动因静态图、字幕或对白而豁免。响度/真峰使用同一音频的 [loudnorm](https://ffmpeg.org/ffmpeg-filters.html#loudnorm) 整段 input_i / input_tp 实测 JSON，不改写文件；默认 -16 LUFS ±1、真峰≤-1.5 dBTP（可配置）；无有效信号与无法测量有单独提示。

阻断：解码失败、期望快照不一致、正式片无音轨、真峰超限。黑屏/静帧/无声、声画起止及响度超目标为需人工确认警告。预演与正式片用途明确，报告无论结果都设 creativeStatus=unreviewed / productionReady=false，不声称创作、角色、口型、字幕、声音表演或最终验收通过。检查前后核对 SHA，文件变化或取消不返回可采用报告。

实测测试：合成实际 4 秒 H.264/AAC 动画、黑屏和静帧尾/无声尾，显式导演停顿，无音轨、超峰值、损坏文件及帧数预期负例。未调用任何模型。
