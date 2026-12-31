import { compileSubtitles } from "../subtitles/compile";
import { canonicalJson } from "../core/json";
import type { DirectorShot } from "../film";
import { currentDirectorProposal } from "../film";
import { compileTimeline, mapVideoFrame, ticksPerFrame, TICKS_PER_SECOND } from "../timeline";
import { artForShot, type Input } from "./art";
import { rehearsalState, type Rehearsal } from "./rehearsal";

/** The first and last *non-zero* image contribution may both be inside a dissolve.
 * Keep a real source clock even when the planned action is already at rest. */
export function cutState(input: Input, shot: DirectorShot) {
  const plan = compileTimeline(input.timeline);
  const proposal = currentDirectorProposal(input.film);
  const chosen = input.production.takeSelections.find(s => s.shotId === shot.id)?.takeId;
  const spans = plan.videoSpans.filter(s => (s.shotId ?? s.clipId) === shot.id);
  const current = !!chosen && spans.some(s => s.takeId === chosen) &&
    spans.every((s,i) => !i || s.timelineStartTick === spans[i-1]!.timelineEndTick);
  const first = spans[0], last = spans.at(-1);
  const transitions = plan.transitions.filter(t => spans.some(s => s.clipId === t.rightClipId || s.clipId === t.leftClipId));
  const incoming = transitions.find(t => t.rightClipId === first?.clipId);
  const outgoing = transitions.find(t => t.leftClipId === last?.clipId);
  const firstFrame = incoming ? incoming.startFrame + 1 : first?.outputStartFrame;
  const lastFrame = last ? last.outputStartFrame + last.outputFrames - (outgoing ? 2 : 1) : undefined;
  const art = artForShot(input, shot);
  const identity = spans.map(s => {
    const asset = input.assets.find(a => a.id === s.assetId);
    const take = input.production.takes.find(t => t.id === s.takeId && t.shotId === shot.id && t.assetId === s.assetId);
    return { clipId: s.clipId, takeId: s.takeId, assetId: s.assetId, sha256: asset?.sha256,
      sourceInTick: s.sourceInTick, sourceOutTick: s.sourceOutTick, start: s.outputStartFrame, count: s.outputFrames,
      retime: s.retime, takeInTick: take?.sourceInTick,
      stale: !current || !take || !!take.staleReason || take.proposalId !== proposal?.id ||
        take.outlineId !== proposal?.outlineId || take.scriptRevision !== input.film.scriptRevision ||
        s.sourceInTick < take.sourceInTick || s.sourceOutTick > take.sourceOutTick ||
        (take.id !== chosen && !s.lockedSource) };
  });
  const related = plan.videoSpans.filter(s => !spans.includes(s) &&
    transitions.some(t => t.leftClipId === s.clipId || t.rightClipId === s.clipId));
  const scene = input.stage.worlds.find(w => w.sceneId === shot.sceneId);
  const common = {
    project: input.project.id, episode: input.production.activeEpisodeId, script: input.film.scriptRevision,
    proposal: proposal?.id, shot, chosen, identity, transitions,
    handles: related.map(s => [s.clipId, s.assetId, s.takeId ?? null,
      input.assets.find(a => a.id === s.assetId)?.sha256 ?? null, s.sourceInTick, s.sourceOutTick]),
    rate: plan.frameRate, width: plan.width, height: plan.height, cameras: scene?.cameras,
    bindings: input.stage.bindings.filter(b => b.shotId === shot.id), art: art.value,
  };
  const episode = input.production.activeEpisodeId;
  const overlay = input.production.episodeOverlays.find(o => o.episodeId === episode);
  const subtitles = input.production.subtitleDocuments.find(d => d.episodeId === episode);
  const period = ticksPerFrame(plan.frameRate);
  const windows = spans.map(span => {
    const incomingEdge = transitions.find(t=>t.rightClipId===span.clipId);
    const outgoingEdge = transitions.some(t=>t.leftClipId===span.clipId);
    return [incomingEdge ? incomingEdge.startFrame+1 : span.outputStartFrame,
      span.outputStartFrame+span.outputFrames-(outgoingEdge ? 1 : 0)] as const;
  });
  const visible = (start:number, end:number) => windows.some(([lo,hi])=>
    Math.max(lo,Math.ceil(start/period)) < Math.min(hi,Math.ceil(end/period)));
  // The episode binding is validated separately before rendering. Only visible pixels
  // belong to this review, including incoming handles but excluding zero-weight frames.
  const layers = overlay?.document.clips.filter(c => visible(c.timelineStartTick,c.timelineEndTick))
    .map(clip => ({clip, digest:input.assets.find(a=>a.id===clip.assetId)?.sha256 ?? null})) ?? [];
  const doc = subtitles?.document;
  const cues = doc ? compileSubtitles(doc,plan).cues.filter(c=>visible(c.startTick,c.endTick)).map(cue=>({
    cue, highlights:doc.wordHighlightApprovals?.filter(h=>h.lineId===cue.lineId && h.language===doc.language) ?? [],
  })) : [];
  const basis = canonicalJson({...common, visibleCutVersion:2, layers, cues});
  // Never project a stale legacy record into the new scope by discarding old fields.
  const acceptsBasis = (stored:string) => stored === basis ||
    (!stored.includes('"visibleCutVersion":2') && stored === canonicalJson({...common,overlay,subtitles}));
  function at(frame: number) {
    if (!Number.isSafeInteger(frame) || frame < 0 || frame >= plan.totalFrames) return;
    const visible = mapVideoFrame(plan, frame)?.contributors.filter(c => c.weightNumerator > 0) ?? [];
    const sample = visible.find(c => spans.includes(c.span));
    if (!sample) return;
    const source = identity.find(item => item.clipId === sample.span.clipId)!;
    return { frame, source, sourceTick: sample.sourceTick, combined: visible.length !== 1,
      handle: sample.handle, relativeTick: source.takeInTick === undefined ? undefined : sample.sourceTick - source.takeInTick };
  }
  const end = lastFrame !== undefined ? at(lastFrame) : undefined;
  return { basis, acceptsBasis, firstFrame, lastFrame, end, spans, at, transitions };
}
export type CutState = ReturnType<typeof cutState>;

export function projectedEnd(cut: CutState, p: Rehearsal, durationTick: number) {
  const end = cut.end;
  if (!end || end.combined || end.source.stale || end.relativeTick === undefined || end.relativeTick < 0) return;
  // User-facing comparison only. Endpoint extrapolation is prohibited.
  const t = end.relativeTick;
  if (t >= durationTick) return;
  return { sample: rehearsalState(p, t, durationTick), t,
    marginSec: (t - p.stopSec * TICKS_PER_SECOND) / TICKS_PER_SECOND };
}


