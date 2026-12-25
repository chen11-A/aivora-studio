# H07 / letter-lab：时码及接缝参考阶段记录

- 旧视频对应的镜内动作音效和画面包装逐项绑定选用视频 ID、素材摘要、事件内容和剪辑时间参数；更换选版、修改事件或时间参数后需重新确认。旧工程未知状态不能视为通过。剪辑预览明确提示，导出预检、MP4、精剪素材包和剪映草稿分别拦截未确认状态；导出还校验实际文件摘要。
- `npx vitest run src/shared/timed-visual-review.test.ts src/main/media/timed-visual-integrity.test.ts`：2 项通过；覆盖真实 SQLite 保存、选版、同路径替换、四个导出入口的拦截。`jianying-draft-pack.test.ts`、`v24-cinematics-nle.test.ts` 的夹具已明确分别确认音效/包装，后者实际使用 FFmpeg 出片与精剪包。该审校仅覆盖已有动作音效与画面包装，项目尚无可声明完成的人物遮挡跟踪。
- `npx vitest run src/main/media/v285-dogfood-blockers.test.ts -t '3. isolates seam packages'`：真实 FFmpeg 抽帧与打包通过，覆盖未确认阻断、批准原目标、排除目标只用起帧、替换为现有素材、保留历史包和回流文件；没有提交外部服务。
- `npx vitest run src/main/media/seam-frame-review.test.ts src/renderer/features/editor/SeamContinuationModal.test.tsx`：摘要绑定、变更失效与 React 界面需图片加载及明确选择后确认通过。审核范围包括所选起帧和目标、策略、插镜/替前/替后及提示词。整包保留目录不再因再次打包被覆盖。
- 限制：上述 UI 测试使用模拟桥，不代表原生桌面真人验收；Ingredients 与 Extend 所有参考逐项排除、完整替代目标编辑与多轮意见仍待实现；真实补拍、人工确认动作物理与前后镜连播未测。
- 类型检查与相关文件定向 ESLint 通过，工作树仍由多代理并行修改，最终冻结版本须重新执行全量验证。
