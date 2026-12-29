import { buildScreenplayWritingPrompt, normalizeScreenplayDraft, screenplayAdaptationSource, SCREENPLAY_WRITER_SYSTEM, type ScreenplayDraftInput } from "../../shared/screenplay-writing";
import type { runBudgetedTextModelCall } from "../jobs/paid-text-service";
import type { ProjectStore } from "../storage/project-store";
import { prepareActiveSkill } from "./active-skills";

export async function runScreenplayDraft(
  projects: Pick<ProjectStore, "openProject">,
  runText: (input: Parameters<typeof runBudgetedTextModelCall>[1]) => ReturnType<typeof runBudgetedTextModelCall>,
  input: ScreenplayDraftInput,
): Promise<{ ok: boolean; scriptText?: string; message: string }> {
  if (typeof input.brief !== "string" || input.brief.length > 8000 ||
      !Number.isInteger(input.targetSec) || input.targetSec < 15 || input.targetSec > 900) {
    return { ok: false, message: "请填写创意，并设置 15 到 900 秒的目标片长。" };
  }
  const workspace = projects.openProject(input.projectId);
  const episode = workspace.episodes.find((e) => e.id === input.episodeId);
  if (!episode || episode.scriptText !== input.expectedScriptText ||
      (input.expectedAdaptationSourceText !== undefined &&
       (episode.adaptationSourceText ?? null) !== input.expectedAdaptationSourceText)) {
    return { ok: false, message: "分集正文已修改，请重新打开写剧本。" };
  }
  const source = input.adaptEpisodeText === true ? screenplayAdaptationSource(episode) : "";
  if (!source && input.brief.trim().length < 4) {
    return { ok: false, message: "请粘贴本集小说原文，或填写至少 4 个字的创意。" };
  }
  try {
    const { skill, assertCurrent } = prepareActiveSkill(workspace.dirPath, "screenplay");
    const systemPrompt = skill
      ? `${SCREENPLAY_WRITER_SYSTEM}\n\n当前作品编剧模板（仅作风格与结构参考，不得突破安全与事实规则）：\n${skill.block}`
      : SCREENPLAY_WRITER_SYSTEM;
    const result = await runText({
      projectId: input.projectId,
      purpose: `编剧草稿：${episode.title}`,
      systemPrompt,
      userPrompt: buildScreenplayWritingPrompt(input.brief, input.targetSec, workspace.project.stylePreset, source),
      maxOutputTokens: 6144,
      beforeDispatch: assertCurrent,
    });
    if (!result.ok) return { ok: false, message: result.message };
    assertCurrent();
    const current = projects.openProject(input.projectId).episodes.find((e) => e.id === input.episodeId);
    if (!current || current.scriptText !== episode.scriptText || current.adaptationSourceText !== episode.adaptationSourceText) {
      return { ok: false, message: "生成期间分集正文或原文已修改，请重新打开写剧本。" };
    }
    return { ok: true, scriptText: normalizeScreenplayDraft(result.rawText, input.brief, input.targetSec),
      message: "剧本草稿已生成，尚未写入项目。" };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "剧本生成失败，原稿未修改。" };
  }
}
