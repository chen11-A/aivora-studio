# 本地 3D 指导片（Phase 3A / F07）

[Blender Studio 预演与布局](https://studio.blender.org/blog/wing-it-a-lesson-in-the-mixture-of-layout-and-previs/)
和 [Playblast 制作流程](https://studio.blender.org/tools/user-guide/project_tools/usage-playblast) 将预演本地渲染作为独立版本供剪辑使用。
选现有 Three.js 相机/几何和 FFmpeg，本轮不引入 Blender 运行时、GPU 或第二套时间轴。
CPU 线框指导片用同一个透视相机、场次模型尺寸、姿态和地标，保留全部线条（不是遮挡正确的美术渲染，也不是 WebGL 像素等同、深度、骨骼或光流）。

`exportStageGuide(state, plan, {startFrame,endFrame}, outputDirectory, tools, {width,height,revision}, signal?)`
以主时间轴半开帧区间采样 `sampleStageFrame`。每帧保存 timeline/source/performance tick、原镜头和素材 ID、
相机 ID、样本及原 RGB SHA256；原始 RGB 帧流输入 FFmpeg CFR H.264，无声音；再真实解码校验规格、帧数、时长和每帧的 PTS 与 SHA256。
首尾 PNG 来自控制视频实际解码帧（尾帧是 endFrame-1，而非区间外的状态）。
文件 SHA256 和修订依据保存在 manifest.json；manifest 最后发布，新路径不覆盖，取消或失败不发布完整工作。
导出值采用独立完整快照；采用前需重新计算 `stageGuideBasis` 核对当前修订与内容并复核文件哈希。不自动应用到正式剪辑。

[Wan VACE 官方 User Guide](https://github.com/ali-vilab/VACE/blob/main/UserGuide.md)
区分 src_video 中深度/姿态等控制类型与普通输入，实际能力取决于节点及预处理；[Google Omni 官方接口](https://aistudio.google.com/docs/omni)
需要遵守具体模型输入槽及段长限制。线框 MP4 并不意味着模型接受它或者遵守运动；
本地 manifest 的 providerVerified 永远 false。只有实际 provider workflow 能力验证、用户授权及真实回片后才允许声称控制已消费。
不将连续 60 秒的本地预演视作一次 API 请求，不上传任何素材或调用付费接口。

实际测试：`pnpm exec vitest run src/v4/stage-export`；
24fps 160×90 本地合成场景，8 秒/192 帧、12 秒/288 帧，非零素材入点，
第 4 秒与第 6 秒分别验证场内关键动作的位置、中间帧确实不同且独立重新解码匹配 SHA256；
另五帧跨剪点实际验证源映射和 PTS；未知绑定、既有目录、错误画幅、开始前及进行中取消验证。
这不是模型成片、美学、3D交互 UI 或双平台性能实测。

### 指导片画面依据 v2

新指导片保存 `basisVersion: 2`。校验包含完整舞台与相机、画面所有片段的素材/源区间/放置/变速、
输出宽高、完整帧时钟、视觉转场和指导片范围/尾帧保持。独立音轨、原声音量、
声音所有权和 ducking 不用于舞台取样，因此不进入 v2 摘要；采用时仍须单独检查实际音轨所有权。
旧未标版本的回执继续使用原完整 RenderPlan 摘要，不迁移或重新签署历史回执；旧回执必须与原基准精确匹配。
