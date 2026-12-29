import { randomUUID } from "node:crypto";
import {
  ANTIGRAVITY_DIRECTOR_SOURCE,
  MAX_WEB_DIRECTOR_REPLY,
  WEB_DIRECTOR_SOURCE,
  type DirectorSplitInput,
  type DirectorSplitResult,
} from "../../shared/director-web-handoff";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";
import { finalizeDirectorProposal, MAX_SHOTS_PER_SCENE } from "./director-grounding";
import {
  alignShotSourceSpan,
  buildDirectorUserPrompt,
  DIRECTOR_SYSTEM_PROMPT,
  parseDirectorProposalJson,
  sanitizeDirectorProposal,
} from "./director-prompt";
import { recordDirectorEvidence } from "./director-proposal-baseline";
import { DirectorChangeKindError } from "./director-normalizations";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";
import { splitNovelParagraphs } from "./screenwriter-outline";
import { reviewProposalAgainstScript } from "./script-reviewer";

const fail = (message: string): DirectorSplitResult => ({ ok: false, message });

export class DirectorWebHandoff {
  private pending: { prompt: string; ticket: string; snapshot: DirectorProposal; softTarget: number } | undefined;

  constructor(private readonly source = WEB_DIRECTOR_SOURCE) {}

  run(ws: ProjectWorkspace, input: DirectorSplitInput): DirectorSplitResult {
    const request = input.webHandoff;
    const agent = this.source === ANTIGRAVITY_DIRECTOR_SOURCE;
    const ep = ws.episodes.find((episode) => episode.id === input.episodeId);
    if (!ep?.scriptText.trim()) return fail("请先保存当前分集的剧本。");
    const snapshot = stampDirectorProposalSnapshot(ws, ep.id, {
      sourceMode: "ai",
      providerSummary: this.source,
      assets: [],
      scenes: [],
    });
    if (request?.kind === "prepare") {
      if (ep.scriptText.length > 24_000) return fail("本集剧本太长，请先预分集，再执行拆镜。");
      const ticket = randomUUID();
      const softTarget = Math.max(4, Math.min(40, input.softTargetShotsPerScene ?? MAX_SHOTS_PER_SCENE));
      const prompt = [
        DIRECTOR_SYSTEM_PROMPT,
        "必须保留原文的换场与对白。明确地点变化、每镜开场和收镜状态、道具交接；未给出的事实不要补造。",
        `在 JSON 顶层添加 "handoffId": "${ticket}"，原样返回该值。不要给出其他输出。`,
        buildDirectorUserPrompt({
          episodeTitle: ep.title,
          scriptText: ep.scriptText,
          aspectRatio: ws.project.aspectRatio,
          knownCharacters: ws.assets.filter((a) => a.kind === "character").map((a) => a.name),
          knownScenes: ws.assets.filter((a) => a.kind === "scene").map((a) => a.name),
          softTargetShotsPerScene: softTarget,
        }),
      ].join("\n\n");
      this.pending = { prompt, ticket, snapshot, softTarget };
      return { ok: true, message: agent ? "导演任务已准备好。" : "网页拆镜指令已准备好。", webHandoff: { ticket, prompt } };
    }
    const pending = this.pending;
    if (
      request?.kind !== "import" ||
      !pending ||
      pending.ticket !== request.ticket ||
      pending.snapshot.targetProjectId !== snapshot.targetProjectId ||
      pending.snapshot.targetEpisodeId !== snapshot.targetEpisodeId
    ) {
      return fail("这份拆镜结果没有对应的分集，请重新准备拆镜指令。");
    }
    if (
      pending.snapshot.targetScriptSha256 !== snapshot.targetScriptSha256 ||
      pending.snapshot.targetDependencySha256 !== snapshot.targetDependencySha256 ||
      pending.snapshot.sourceEvidenceDigest !== snapshot.sourceEvidenceDigest
    ) {
      return fail("剧本或分集素材已修改，请重新准备拆镜指令。");
    }
    if (typeof request.reply !== "string" || !request.reply.trim() || request.reply.length > MAX_WEB_DIRECTOR_REPLY) {
      return fail(agent ? "导演 Agent 返回空结果或结果过长，请先分集。" : "请粘贴完整的 Gemini JSON 回复；过长时请先把剧本分集。");
    }
    try {
      const trimmed = request.reply.trim();
      const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? trimmed;
      const start = fenced.indexOf("{");
      const end = fenced.lastIndexOf("}");
      if (start < 0 || end <= start) {
        return fail(agent ? "导演 Agent 返回的提案格式不正确，请重试。" : "Gemini 回复格式不完整，请复制完整 JSON，不要只复制解释文字。");
      }
      const raw = fenced.slice(start, end + 1);
      const payload = JSON.parse(raw) as { handoffId?: unknown } | null;
      if (payload?.handoffId !== pending.ticket) {
        return fail(agent ? "导演 Agent 结果编号不匹配。" : "回复编号不匹配，请粘贴这一次拆镜的 Gemini 回复。");
      }
      const parsed = parseDirectorProposalJson(raw, this.source);
      const paragraphs = splitNovelParagraphs(ep.scriptText);
      const candidate: DirectorProposal = {
        ...pending.snapshot,
        assets: parsed.assets,
        scenes: parsed.scenes.map((scene) => ({
          ...scene,
          existingSceneId: undefined,
          sourceAnchor: undefined,
          sceneReferenceAssetIds: undefined,
          locationZoneId: undefined,
          shots: scene.shots.map((shot) => ({
            ...shot,
            existingShotId: undefined,
            sourceAnchor: undefined,
            speakerAssetId: undefined,
            dialogueTurns: shot.dialogueTurns?.map((turn) => ({ ...turn, speakerAssetId: null })),
            continuityIn: shot.continuityIn
              ? { ...shot.continuityIn, sceneAssetId: undefined, locationZoneId: undefined }
              : undefined,
            continuityOut: shot.continuityOut
              ? { ...shot.continuityOut, sceneAssetId: undefined, locationZoneId: undefined }
              : undefined,
            sourceSpan: alignShotSourceSpan({ ...shot, sourceSpan: null }, paragraphs, 0, paragraphs.length - 1),
          })),
        })),
      };
      const proposal = finalizeDirectorProposal(
        sanitizeDirectorProposal(candidate, ep.scriptText, ws.assets),
        ep.scriptText,
        pending.softTarget,
      );
      const reviewReport = reviewProposalAgainstScript({
        proposal,
        scriptText: ep.scriptText,
        contentMode: ep.contentMode,
        existingAssets: ws.assets,
        episodeTitle: ep.title,
      });
      this.pending = undefined;
      const reviewed = { ...proposal, reviewReport };
      recordDirectorEvidence(reviewed, [{
        range: ep.title, userPrompt: pending.prompt, systemPrompt: "", rawReply: request.reply,
        template: null, reused: false, handoff: true,
      }]);
      return { ok: true, proposal: reviewed, message: "已导入为拆镜提案，请先预览再采纳。" };
    } catch (error) {
      if (error instanceof DirectorChangeKindError) return fail(error.message);
      return fail(agent ? "导演 Agent 返回的提案格式不正确，请重试。" : "Gemini 回复格式不完整，请复制完整 JSON，不要只复制解释文字。");
    }
  }
}
