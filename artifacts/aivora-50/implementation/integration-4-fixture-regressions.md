# 集成测试夹具修正

`v283-dogfood-regressions.test.ts` 原有 SRT 夹具直接写 cue 而无剪辑摘要，按 R30 保护必须视为过期。先断言 `__episode_srt_stale__` 阻断，再绑定当前剪辑摘要并保留原来两条有效 cue、跨镜和空分集回退断言；断言绑定后过期问题消失。

`v262-editor-ux.test.tsx` 原有复制撤销测试未设置当前作品，并用不存在的镜头 ID 模拟删除。现使用浏览器预览实际复制，设置当前作品，依次撤销、重做、再次撤销，并检查调用及每一步实际镜头状态。

`pnpm exec vitest run src/main/storage/v283-dogfood-regressions.test.ts src/renderer/features/editor/v262-editor-ux.test.tsx --reporter=dot` 9/9；`pnpm exec vitest run src/main/media/v251-cross-shot-srt-roundtrip.test.ts --reporter=dot` 2/2（包含本机 FFmpeg 处理）；`pnpm run typecheck` 通过。
