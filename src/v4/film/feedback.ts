import type { ProjectContent } from "../core/types";
import type { StoredObservation } from "../core/observation-state";
import type { TimelineClip, TimelineDocument } from "../timeline";
import { canonicalJson, detached } from "../core/json";
import type { DirectorPreference, DirectorRevisionCard, DirectorTechnique, FilmCommand, FindingLink } from "./types";
import { currentDirectorProposal, currentAssetCandidates } from "./validation";

type Context = ProjectContent<unknown>;
type FeedbackCommand = Extract<FilmCommand, { type: "addDirectorRevisionCard" | "directorDecision" }>;
function timelineOf(content: Context): Partial<TimelineDocument> {
  return (content.timeline ?? {}) as Partial<TimelineDocument>;
}
export function picture(content: Context): readonly TimelineClip[] {
  return timelineOf(content).tracks?.find(t => t.kind === "video")?.clips ?? [];
}
export function citedTargets(item: StoredObservation, findingIndex: number) {
  const { record, manifest } = item;
  const finding = record.findings[findingIndex];
  const cited = manifest.frames.filter(f => finding?.frameIds.includes(f.id));
  return [...new Set(cited.map(f => f.targetIndex))].map(targetIndex => ({
    target: manifest.basis.targets[targetIndex]!,
    link: {
      targetIndex, findingIndex, frameIds: cited.filter(f => f.targetIndex === targetIndex).map(f => f.id),
      basis: manifest.basis, evidenceDigest: manifest.evidenceDigest, recordId: record.recordId,
    } satisfies FindingLink,
  }));
}

/** Called inside the repository transaction, before applying an editor-supplied command.
 * A renderer-provided digest, status, frame list or shot alone is never an authorization. */
export function verifyDirectorEvidence(command: FeedbackCommand, records: readonly StoredObservation[], revision: number) {
  let link: FindingLink | undefined;
  if (command.type === "addDirectorRevisionCard") {
    const { card } = command;
    if (card.techniqueId || card.context || card.revoked) throw Error("不能借修订卡写入技法、历史或预先批准的依据。");
    link = card.evidence;
    if (card.observationRecordId !== link?.recordId || (!link && (card.scope || card.disposition || card.attempt)))
      throw Error("请从当前观察的实际引用帧开始。");
  } else {
    const d = command.decision;
    if (d.kind === "technique") link = d.technique.evidence;
    if (d.kind === "preference") link = d.preference.evidence;
  }
  if (!link) return;
  const stored = records.find(r => r.record.recordId === link!.recordId);
  if (!stored || stored.record.status !== "current" || stored.manifest.basis.revision !== revision ||
    !Number.isSafeInteger(link.findingIndex) || !Number.isSafeInteger(link.targetIndex))
    throw Error("观察已是历史记录，请按现稿重新看片。");
  const claim = citedTargets(stored, link.findingIndex).find(x => x.link.targetIndex === link!.targetIndex);
  if (!claim || canonicalJson(claim.link) !== canonicalJson(link))
    throw Error("意见只能用于实际引用帧所属的候选与剪辑窗。");
  if (command.type === "addDirectorRevisionCard" && command.card.shotId !== claim.target.shotId)
    throw Error("责任镜与意见引用帧不一致。");
  const finding = stored.record.findings[link.findingIndex]!;
  if (command.type === "addDirectorRevisionCard" && command.card.issueSummary !== finding.text)
    throw Error("原始观察必须原样保留，作者指令请单独记录。");
  if (command.type === "directorDecision" && command.decision.kind === "technique" && finding.kind !== "fact")
    throw Error("创作建议不能充当技法的实际观察依据。");
}

/** Relevant cuts only. Ordinary unrelated jobs and the card write itself bump revision. */
export function reviewContext(content: Context, shotId: string, link?: FindingLink) {
  const proposal = currentDirectorProposal(content.film);
  const ids = new Set([shotId, ...(link?.basis.targets.map(t => t.shotId) ?? [])]);
  const picks = content.production.takeSelections.filter(t => ids.has(t.shotId));
  const shots = proposal?.shots.filter(s => ids.has(s.id)) ?? [];
  if (!shots.some(s => s.id === shotId) || shots.length !== ids.size || !proposal) return "";
  const episodeId = content.scenes.find(s => s.id === shots[0]?.sceneId)?.episodeId;
  const timeline = episodeId === content.production.activeEpisodeId ? timelineOf(content) :
    content.production.episodeTimelines.find(x => x.episodeId === episodeId)?.timeline as TimelineDocument | undefined;
  const clips = timeline?.tracks?.find(t => t.kind === "video")?.clips ?? [];
  const takeIds = new Set(content.production.takes.filter(t => ids.has(t.shotId)).map(t => t.id));
  const relevant = clips.flatMap((c, i) => ids.has(c.shotId ?? c.id) || (c.takeId && takeIds.has(c.takeId)) ?
    [{ c, nextTransition: clips[i+1]?.transitionIn }] : []);
  if (link) {
    if (link.basis.projectId !== content.project.id || link.basis.targets[link.targetIndex]?.shotId !== shotId) return "";
    const placements: number[] = [];
    for (const t of link.basis.targets) {
      const take = content.production.takes.find(x => x.id === t.takeId);
      const asset = content.assets.find(a => a.id === t.assetId);
      if (!take || !asset || take.assetId !== t.assetId || take.shotId !== t.shotId || take.staleReason ||
          take.proposalId !== proposal.id || take.outlineId !== proposal.outlineId ||
          take.scriptRevision !== proposal.scriptRevision || asset.sha256 !== t.sha256 || asset.byteLength !== t.byteLength) return "";
      const selected = picks.some(row => row.shotId === t.shotId && row.takeId === t.takeId);
      if (t.role === "adopted" ? !selected : t.role === "alternate" && selected) return "";
      const matches = clips.filter(c => c.takeId === t.takeId);
      if (!t.clipId && matches.length > 1) return "";
      if (t.clipId || t.role === "previous" || t.role === "next" || (t.role === "adopted" && matches.length)) {
        const pos = clips.findIndex(c => (!t.clipId || t.clipId === c.id) && c.takeId === t.takeId &&
          c.assetId === t.assetId && c.sourceInTick === t.sourceInTick && c.sourceOutTick === t.sourceOutTick);
        if (pos < 0) return "";
        placements.push(pos);
      }
    }
    if (link.basis.purpose === "seam" && placements[0]! + 1 !== placements[1]) return "";
  }
  const entities = new Set(shots.flatMap(s => s.referenceEntityIds));
  return canonicalJson({
    project: content.project.id, scriptRevision: content.film.scriptRevision, proposal: proposal.id,
    outline: proposal.outlineId, episodeId, shots, picks: picks.map(t => [t.shotId, t.takeId ?? null]),
    refs: currentAssetCandidates(content.film).filter(c => entities.has(c.entityId)).map(c => c.id).sort(),
    frameRate: timeline?.frameRate, width: timeline?.width, height: timeline?.height, relevant,
  });
}

export function localOnlyScope(text: string) {
  if (/只(?:需|要|用|许)?(?:把|改|修|加深|调整)?[^，。；\n]{0,14}(?:字|落款|署名|墨色)|(?:动作|手|表演)(?:都)?(?:不要动|不变|别动|不动|保持)|(?:不要|禁止|别|不得)(?:重写|改|动)(?:手|动作|表演)/u.test(text))
    return "lettering";
  if (/(?:只改|仅改|仅修|只调)(?:声音|音量|配音|对白|原声)/u.test(text)) return "sound";
  return undefined;
}

export function techniqueUsable(content: Context, method: DirectorTechnique) {
  if (method.revoked || method.projectId !== content.project.id || method.stage !== "video") return false;
  if (method.studyId) return !!content.film.studies?.some(s => s.id === method.studyId && !s.revoked && s.localOnly &&
    content.assets.some(a => a.id === s.assetId && a.sha256 === s.sha256));
  const link = method.evidence;
  return !!link && !!method.context &&
    reviewContext(content, link.basis.targets[link.targetIndex]!.shotId, link) === method.context;
}
export function revisionCurrent(content: Context, card: DirectorRevisionCard) {
  if (card.revoked || !card.context || (card.observationRecordId && !card.evidence)) return false;
  if (card.techniqueId && !content.film.techniques?.some(t => t.id === card.techniqueId && techniqueUsable(content, t))) return false;
  return reviewContext(content, card.shotId, card.evidence) === card.context;
}
export function activeRevisionCards(content: Context, shotId: string) {
  const eligible = (content.film.revisionCards ?? []).filter(card => card.shotId === shotId &&
    card.category !== "audio" && (card.scope === "performance" || card.scope === "camera") &&
    // A project context also exists on legacy notes. Only an explicit use of a
    // technique or a repair of an identified observation can instruct a model.
    (card.techniqueId
      ? card.scope === "performance" && !card.disposition && !card.evidence && !card.observationRecordId
      : card.disposition === "repair" && !!card.evidence && !!card.observationRecordId &&
        card.observationRecordId === card.evidence.recordId && !!card.protections?.trim()) &&
    !localOnlyScope(card.issueSummary + "\n" + card.actionInstruction) && revisionCurrent(content, card));
  return eligible.map(card => ({ ...card, actionInstruction: card.protections ?
    card.actionInstruction + "。必须保留：" + card.protections : card.actionInstruction }));
}
export function heldReviewShots(content: Context) {
  const clips = picture(content);
  const holds = (content.film.revisionCards ?? []).filter(card => {
    if (card.revoked || card.disposition !== "reject" || !card.evidence) return false;
    const t = card.evidence.basis.targets[card.evidence.targetIndex];
    // A rejected source that is adopted later must still be reviewed. Unused alternates never block.
    return t && clips.some(c => c.takeId === t.takeId && c.assetId === t.assetId &&
      c.sourceInTick < t.sourceOutTick && t.sourceInTick < c.sourceOutTick);
  });
  return [...new Set(holds.map(c => c.shotId))];
}
export function bindCard(content: Context, input: DirectorRevisionCard) {
  const card = detached(input);
  if (card.evidence) {
    if (!["review","lettering","sound","performance","camera"].includes(card.scope ?? "") ||
        !["repair","reject"].includes(card.disposition ?? "") || !Number.isSafeInteger(card.attempt) || card.attempt! < 1)
      throw Error("请选择修改范围、处理决定和真实尝试编号。");
    const narrow = localOnlyScope(card.issueSummary + "\n" + card.actionInstruction);
    if (narrow && (card.scope === "performance" || card.scope === "camera")) throw Error("局部改字或保留表演的要求不能改写整镜。");
    if (card.disposition === "repair" && (card.scope === "performance" || card.scope === "camera") &&
        content.production.takeSelections.some(s => s.shotId === card.shotId && s.locked)) throw Error("请先解除本镜锁定。");
    if (card.disposition === "repair" && (card.scope === "performance" || card.scope === "camera") &&
        (!card.protections?.trim() || card.actionInstruction.trim() === card.issueSummary.trim()))
      throw Error("请另写作者指令与保护项，不可将观察原话直接转成指令。");
  }
  const context = reviewContext(content, card.shotId, card.evidence);
  if (card.evidence && !context) throw Error("候选、剪辑范围或导演计划已过期。");
  return { ...card, context };
}

export function preferenceCurrent(content: Context, p: DirectorPreference) {
  if (p.revoked || p.reason !== "compared" || !p.context) return false;
  const link = p.evidence, t = link.basis.targets[link.targetIndex];
  return !!t && t.role === "adopted" && reviewContext(content, t.shotId, link) === p.context &&
    picture(content).some(c => c.takeId === t.takeId && c.id === t.clipId && !c.retime && !c.transitionIn) &&
    !heldReviewShots(content).includes(t.shotId);
}
