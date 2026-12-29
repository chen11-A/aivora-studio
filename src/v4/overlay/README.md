# F09 V2 叠加 / 画中画

- 一条明确 V2，静态 PNG/JPEG 或已验证 CFR 普通视频，源区间与主时间线呈现区间分开（视频 1×，静态图没有固有时长）。当前片段不重叠，无自动音轨、无未声明效果，未知属性报错。
- 归一化画框 width/height，归一化 x/y/opacity 帧关键帧；compileOverlay 明确转换为偶数输出像素位置和 8 位 alpha，关键帧之间整数线性插值，保持原显示比例，透明留白，保留图片 alpha。采样半开区间和主视频编译计划一致，比较有序主画面时间线 basis。无任意旋转、速度、裁剪、滤镜或多层重叠。
- `prepareOverlayGraph(plan,overlay,baseLabel,firstInput,staging,resolver,tools,signal?,frame?)` 供未来直接嵌入现有画面/字幕编码图（叠加后再烧字幕）。在实际私有 staging 对显式素材 ID + SHA256 复制并检查，发布前重新检查原素材；同一公式用于整片动态合成与 settle preview。输入 V2 的声音从不被映射。
- 独立实际验收/工作接口 `renderOverlayMp4` 使用已渲染基准 MP4，加一遍视频编码作独立证明，原基准唯一 AAC 音轨只复制 packet；`renderOverlayFrame` 使用由现有预览产生的基准 PNG；两者只发布新输出。未来集成使用共同 graph 避免重复视频编码，不宣称当前生产 UI 已接入。
- 真实测试：12 frame 基准；半透明 2:1 still 在 1:1 画框内移动并渐隐（实际 red 127→85→40→0、透明留白）；24fps 视频按 30fps 主时针正确持帧，独立 V2 音轨不写入输出，实际解码原 AAC 样本相同；同帧 PNG 预览/MP4 像素重合，旧输出不覆盖，过期源和时间线拒绝。非音乐工程诊断样本，无远程模型。
