import type { AivoraV22DesktopApi } from "../../shared/types/v22-workbench";

export function createV22PreviewFallback(): AivoraV22DesktopApi {
  return {
    buildTurnaroundPrompt: async ({ assetId }) => ({
      ok: true,
      assetId,
      prompt: "角色设定三视图（正面、正侧面、背面站姿并列，中性浅灰纯背景，同一身高比例，无文字标签）。",
      message: "已生成三视图预览提示词",
    }),
    buildGridKeyframePrompt: async ({ layout, startShotId }) => ({
      ok: true,
      layout,
      cellCount: layout === "3x3" ? 9 : 4,
      prompt: `电影分镜 ${layout} 宫格图，严格等分无白边无文字水印，人物服饰光影一致。`,
      targetShotIds: [startShotId],
      message: "已生成宫格预览提示词",
    }),
    splitGridImageAndAssign: async () => ({
      ok: false,
      message: "请在桌面端导入宫格原图执行 FFmpeg 自动切分",
    }),
    listSkillTemplates: async () => ({
      skills: [
        {
          id: "storyboard-default",
          name: "默认分镜视觉提示词模板",
          version: "2.0.0",
          stage: "storyboard",
          sha256: "preview",
          body: "仅描写画面内可见角色、景别、运镜、光线与动作。",
          rawMarkdown: "---\nname: 默认分镜视觉提示词模板\nversion: 2.0.0\nstage: storyboard\n---\n仅描写画面内可见角色、景别、运镜、光线与动作。",
          isDefault: true,
        },
      ],
      active: { screenplaySkillId: "screenplay-default", storyboardSkillId: "storyboard-default" },
    }),
    saveSkillTemplate: async () => ({ ok: false, message: "请在桌面端保存自定义 SKILL.md 模板" }),
    setActiveProjectSkills: async ({ screenplaySkillId, storyboardSkillId }) => ({
      ok: true,
      active: {
        screenplaySkillId: screenplaySkillId ?? "screenplay-default",
        storyboardSkillId: storyboardSkillId ?? "storyboard-default",
      },
      message: "已在预览模式切换模板",
    }),
    getAudioWaveformPeaks: async ({ bins = 80 }) => ({
      ok: true,
      peaks: Array.from({ length: bins }, (_, i) => Number((0.25 + 0.5 * Math.abs(Math.sin(i * 0.45))).toFixed(3))),
      durationSec: 12,
      cached: true,
    }),
  };
}
