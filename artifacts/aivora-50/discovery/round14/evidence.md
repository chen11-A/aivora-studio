# 第十四轮实验记录

[快照与文件散列](hashes.txt)。复制研究用 h01-desktop 的 out 与 package.json。工作区源码只读。测试时临时生成的书架模型为13,836个三角形，装订书、桌子、灯与前后架子由 Three.js 几何构成。真实产品工程通过 AIVORA 恢复前轮备份，弹窗文件选择由测试指定，桌面接口准备摄像机、传入无效测试连接。浏览器网络拦截，未配置真实账号。未测试真实供应商调用、付费、实机真人质量或观众盲评。

**复现** 请在 discovery 下新建同层实验目录，复制本轮 out、package.json、所有 cjs、measure.py、review.html、turn.jpg、compare.jpg、three-modes.jpg，保留同级 round13 的 copy-1798200542867.zip 和 r34-e62/box.gltf。按下面次序运行。不要在原目录重跑覆盖证据。脚本需仓库原有运行环境和 FFmpeg、Python、Pillow、NumPy。路径相对实验目录。

1. node store.cjs 生成本地内嵌模型。node view.cjs 新建场景并导入，验证默认画面、俯视和三通道，用软件原始 canvas 固定取0、0.5、1。见[原场景](scene.json)、[运行记录](frames.jsonl)和[界面](backdrop_composite-ui.png)。
2. node plate.cjs 获取无人物中间机位的单图并在同一软件重新导入，测试弧形和无深度图情况。node card-movie.cjs 从同一隔离库烘焙 A。node paired.cjs 另取无人物的[颜色](paired-color.png)与[深度](paired-depth.png)，在[软件中绑定](depth-asset.png)，重开再查[状态](paired.json)。各测试用不同的隔离库，同一实验的后续步骤按本地状态文件重用库。
3. node bake.cjs 生成 B 与第二次同轨烘焙。先将测试路由配置为 Omni，再分别不绑定和勾选首帧，均不选尾图或视频。分别到生成确认后取消。查看 [plain.json](plain.json)、[first.json](first.json)、[moved.json](moved.json)。原始第4镜本来是多参考，保留固定运镜作冲突复现。脚本里的 visualInputs 是拟发清单，不能视为收到回片。
4. node stale.cjs 使用 bake 产生的项目重查改机位、还原、把网格换成另一网格、改时长、去沙盘、清首帧，后续改为 first_frame 模式。查看[输出](stale.log)。生成测试卡用 ffmpeg -f lavfi -i testsrc2=size=240x360:rate=1 -frames:v 1 pattern.png。node actor.cjs 进行转身对照。此时网格已换，人物测试只用灰盒通道，不改变先前截图。
5. node wire.cjs 加载源代码中的 Google 适配器，借助内存模拟函数截获由计划文字和实际首帧内容构造的请求，不走网络。各路校验正文与 preview 一致。不是正式派发，也不代表已过所有队列检查。python measure.py 复算[定量结果](metrics.json)。node review-test.cjs 在独立浏览器配置中离线验证[播放、中点、暂停及末帧](viewer.json)。合图为 FFmpeg 等比例缩小后按行拼接，原始单帧仍在同一目录。
6. 历史主线[提示词及采纳](../round13/prompt-audit/report.md)、[实际回片](../round13/omni/report.md)、[锁原声](../round13/handoff/report.md)。本次无新模型回片，切勿用测试场景评价照片级真实感。

读图方法：compare.jpg 每行依次为灰盒、深度、场景合成，three-modes.jpg 依次为单图、颜色加深度、网格。turn.jpg 每列为0°、90°、180°。色卡横截面取原图第620行，亮度为中段通道均值，非光度学测量。蓝色像素指标只适用于本测试夹具。
