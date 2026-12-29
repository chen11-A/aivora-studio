# Phase 1 本地纸面预演

- 导演/界面提供已排序镜头、帧对齐时长、已选静态参考资产 ID 与 SHA-256、规划对白。不要求模型，不消耗额度；不改角色/场景/镜头的已采纳资产。
- PNG/JPEG 由 ffprobe 检查单帧解码，图片没有固有时长；视频参考只使用源首帧，画面有 ANIMATIC REFERENCE / NO VOICE 标签。缺失素材以 ANIMATIC PLACEHOLDER 图卡明示。计划对白保留在 span metadata（界面可随播放头显示），没有假语音或音乐。
- renderAnimatic 先捕获输入、使用明确的 basisDigest，对本地参考的私有副本验证 SHA-256，然后各镜生成实际 CFR clip，交给既有 timeline/FFmpeg hard-cut exporter，验证实际解码帧数、时长、采样率与音频时长；发布前再次验证当前参考 SHA。输出仅新路径，任何既有文件不覆盖。调用层仍必须比较当前 animaticBasis(input) 并通过项目期望修订控制候选注册；此模块不自动采纳。
- 当前不含动图/VFR/3D、临时语音、字幕烧录和成片质量。预演目的是核验真实镜头时长/顺序/换场、对白规划。测试真实两场四镜、三份参考（PNG/JPEG/视频）与缺失图卡、精确接缝中心像素、沉默 PCM、编辑后旧候选不覆盖、中途参考变更拒绝发布。
