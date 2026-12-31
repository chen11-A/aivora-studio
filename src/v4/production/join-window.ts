import { canonicalJson } from "../core/json";
import type { ProjectContent } from "../core/types";
import { currentAssetCandidates, currentDirectorProposal } from "../film";
import { compileOverlay, overlayTimelineBasis } from "../overlay/domain";
import { assertWindowSourceAllowed, compileTimeline, originalSpan, ticksPerFrame, validateRegisteredWindows,
  type TimelineDocument, type WindowEdit } from "../timeline";

/** The UI previews the same decision that production-state independently recomputes. */
export function prepareJoinWindow(content: ProjectContent<TimelineDocument>, shotId: string,
  takeId: string, sourceStart: number): WindowEdit {
  const { timeline, production: p, assets, film } = content;
  const episode = p.activeEpisodeId;
  const shot = content.shots.find(s => s.id === shotId);
  const proposal = currentDirectorProposal(film);
  const planned = proposal?.shots.find(s => s.id === shotId);
  const selected = p.takeSelections.find(s => s.shotId === shotId);
  if (!episode || !shot || content.scenes.find(s => s.id === shot.sceneId)?.episodeId !== episode ||
      !planned || !proposal || !selected?.takeId || selected.locked)
    throw Error("请选择当前分集未锁定的已采用镜头。");
  const references = currentAssetCandidates(film);
  const current = (id?: string) => {
    const t = p.takes.find(v => v.id === id);
    const asset = assets.find(v => v.id === t?.assetId);
    if (!t || t.staleReason || t.stageGuide || t.shotId !== shotId || t.proposalId !== proposal.id ||
        t.scriptRevision !== proposal.scriptRevision || t.outlineId !== proposal.outlineId ||
        t.referenceCandidateIds.some(ref => !references.some(r => r.id === ref && planned.referenceEntityIds.includes(r.entityId))) ||
        !asset || asset.kind !== "video" || !asset.durationTick || t.sourceOutTick > asset.durationTick)
      throw Error("合并要求两段、原声和新候选均为同稿有效素材，不接受失效或专用指导片。");
    return { take: t, hash: asset.sha256 };
  };
  const plan = compileTimeline(timeline);
  validateRegisteredWindows(timeline, p.takes, assets);
  const spans = plan.videoSpans.filter(s => (s.shotId ?? s.clipId) === shotId);
  const [a, b] = spans;
  const placement = spans.find(s => s.takeId === selected.takeId);
  if (!a || !b || spans.length !== 2 || !placement)
    throw Error("当前选版与同镜两段不符，请重新核对。");
  const originals = spans.map(s => {
    const picture = current(s.takeId), sound = current(originalSpan(s).takeId);
    if (s.assetId !== picture.take.assetId || s.sourceInTick < picture.take.sourceInTick || s.sourceOutTick > picture.take.sourceOutTick)
      throw Error("旧画面与登记的候选源窗不一致。");
    return { picture, sound };
  });
  if (originals[0]!.picture.hash === originals[1]!.picture.hash && a.sourceOutTick !== b.sourceInTick)
    throw Error("同一来源的两段原画面有跳帧或重复，请先核对原剪辑。");
  const candidate = current(takeId);
  const {take} = candidate;
  assertWindowSourceAllowed(film.revisionCards, take, assets, p.takes);
  const step = ticksPerFrame(plan.frameRate), length = a.outputFrames + b.outputFrames;
  const available = Math.floor((take.sourceOutTick - take.sourceInTick) / step);
  if (!Number.isSafeInteger(sourceStart) || sourceStart < 0 || sourceStart + length > available)
    throw Error("候选原速长度不足或起帧超出可用范围。");

  const overlays = p.episodeOverlays.filter(o => o.episodeId === episode);
  const overlay = overlays[0];
  if (overlay) {
    if (overlays.length !== 1 || overlay.timelineBasis !== overlayTimelineBasis(plan))
      throw Error("V2 叠加绑定已变化，请先核对。");
    const layer = compileOverlay(overlay.document, plan);
    for (const clip of layer.clips) {
      if (clip.kind !== "still" || clip.keyframes.length !== 1 ||
          !assets.some(v => v.id === clip.assetId && v.kind === "image" && v.sha256 === clip.sha256))
        throw Error("仅支持已绑定且位置固定的静图 V2，动态叠加或来源不明请单独处理。");
    }
  }
  const basis = canonicalJson({ project: content.project.id, episode, spans, originals, candidate, sourceStart,
    overlay: overlay?.document });
  return {
    clipId: placement.clipId, priorTakeId: selected.takeId, priorSha256: current(selected.takeId).hash,
    takeSha256: candidate.hash, targetStart: 0, targetEnd: length, sourceStart, usableStart: 0, usableEnd: available,
    contact: "reviewed", attempt: { id: takeId, first: sourceStart, end: sourceStart + length },
    anchors: [], sourceApproved: true, join: { firstId: a.clipId, secondId: b.clipId, basis, reviewed: true,
      ...(overlay ? { rebindStill: true } : {}) },
  };
}
