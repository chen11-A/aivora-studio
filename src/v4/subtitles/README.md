# v4 Phase 3A 字幕与独立配音时间合同

[美国国会图书馆 SubRip 格式说明](https://loc.gov/preservation/digital/formats/fdd/fdd000569.shtml) 描述了 SRT 时间戳与纯文本结构，
[Aegisub ASS 样式](https://aegisub.org/docs/latest/styles/) 及
[覆盖标签](https://aegisub.org/docs/latest/ass_tags/) 描述排版、边距和内联控制命令；
[Netflix 中文定时文本建议](https://partnerhelp.netflixstudios.com/hc/en-us/articles/215986007-Chinese-Simplified-Timed-Text-Style-Guide) 提供阅读节奏和行长参考。
不绑定具体发行方规则，不从字幕推断人物说话。选择纯 TS、统一 tick 与简单 ASS 样式，避免二套预览/导出时钟或信任任意第三方特效脚本。

- 字幕行保持 beat/shot/take、原放置 id、不可变素材 id、原源时间和原文。语言版本独立保存；修改要求预期修订与单步增量，人工版禁止自动替换。选择语言不静默回退；缺译标错误。takeId 若提供必须吻合时间线对应 takeId。
- split 保留原 occurrence，重复使用同一资产/shot 不会被错误赋字幕。裁切/滚动/调序均以来源区间投射；同源连续分片合并，丢失或部分裁掉显示警告，原始文档保留。输出保存精确有序 timelineBasis，可检测同长度但镜头或素材改变的旧字幕计划。
- 语速/两行/安全区检查为可见文字长度经验估算，不是实测字体像素；实际文字排版由 ASS + 指定字体完成。重叠、缺语言、无可见帧禁止导出。未实现多说话人重叠样式或逐词高亮。
- SRT/ASS 读取 UTF-8 普通文本及时间范围，返回未绑定的 timed text，必须由用户或确认后的 source-bound 操作匹配原文/镜头。ASS 只提取纯文字，不复制风格、定位、图形或生成脚本；遇到覆盖标签明确拒绝。SRT、ASS 输出基于同一字幕计划，在相邻帧可区分的输出帧率用整帧采样量化后编码到毫秒/百分之一秒。ASS 双边距 9%，底部横屏 8%、竖屏 20%，字号与画面短边相对。不自称适配所有设备或字体。本轮不使用第三方字体文件或素材自动下载。
- 实际导入配音是独立音频资产的 48kHz 对齐源区间，`compileVoiceTracks` 核验实测 durationTick 并生成候选对白轨道；如果镜头裁掉源区间或配音比字幕时窗长，拒绝自动吞音/加速，用户需复核。未验证真实说话人、内容或语音对齐，不假装合成配音。调用方明确应用 tracks 或 mixed，同一时间线编译器阻止 native mix + 独立对白的重复播放。不会无提示切换/重做现有音轨。

实测：`pnpm exec vitest run src/v4/subtitles src/v4/timeline` 32/32，含中文英文 SRT/ASS 往返、23.976 fps 逐帧字幕窗口、重复素材/拆分/调序/trim/roll、旧 basis、人工修订、真实音频元数据时长与错误控制。实际烧录媒体、字体可读性、用户授权素材和声画真实听辨由 media/UI 集成验收覆盖。
