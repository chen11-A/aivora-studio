import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { canonicalJson } from "../core/json";
import { compileCurrentOverlay } from "../core/overlay-state";
import type { ProjectAsset } from "../core/types";
import { currentDirectorProposal, type DirectorProposal } from "../film";
import type { ResolveMedia } from "../media";
import {
  assertWindowSourceAllowed, audioSampleAtOrAfterTick, compileTimeline, firstNativeSample, isRetimed,
  originalSpan, ticksPerFrame, type VideoRenderSpan,
} from "../timeline";
import type { Snapshot } from "./contracts";

const highRisk = /夹页|指腹|抽信|捏住|手指|抽出|推门|进门|过门|开门|留读|可读|原文|落款|写着|车次号|口型/;
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

function sampleGroups(snapshot: Snapshot, proposal: DirectorProposal, ids: readonly string[]) {
  const required = new Set<number>(), joins = new Set<number>();
  for (const id of ids) {
    const i = proposal.shots.findIndex(s => s.id === id);
    const shot = proposal.shots[i];
    if (!shot) throw Error("待审镜头不属于当前导演计划。");
    const actions = shot.beatIds.map(key => {
      const beat = snapshot.film.outline!.beats.find(b => b.id === key);
      if (!beat) throw Error("待审镜头缺少当前剧本节拍。");
      return beat.mustShowAction ?? beat.text;
    });
    if (!highRisk.test([shot.title, shot.cameraIntent, ...actions].join(" "))) continue;
    required.add(i);
    for (const n of [i-1, i+1]) {
      if (proposal.shots[n]?.sceneId !== shot.sceneId) continue;
      required.add(n);
      joins.add(Math.max(n, i)); // The right shot must directly follow the left one.
    }
  }
  return { required: [...required].sort((a,b) => a-b), joins };
}

// A fresh cache per review, including the second review immediately before authorization.
function sampleMedia(snapshot: Snapshot, resolve: ResolveMedia) {
  const verified = new Set<string>();
  return async (id: string, kind: ProjectAsset["kind"], out: number) => {
    const matches = snapshot.assets.filter(a => a.id === id);
    const a = matches[0];
    if (!a || matches.length !== 1 || a.kind !== kind || !/^[a-f0-9]{64}$/.test(a.sha256) ||
        !Number.isSafeInteger(a.byteLength) || a.byteLength < 1 ||
        (kind !== "image" && (!Number.isSafeInteger(a.durationTick) || a.durationTick! < out)))
      throw Error("样片素材缺失、身份不明或越过实测时长。");
    if (!verified.has(id)) {
      const hash = createHash("sha256");
      let size = 0;
      try {
        for await (const bytes of createReadStream(await resolve(id))) {
          size += bytes.length;
          hash.update(bytes);
        }
      } catch { throw Error("样片文件无法读取，请重新核对。"); }
      if (size !== a.byteLength || hash.digest("hex") !== a.sha256) throw Error("样片内容已变化，请重核。");
      verified.add(id);
    }
    return a.sha256;
  };
}

function registeredTake(snapshot: Snapshot, proposal: DirectorProposal, span: VideoRenderSpan) {
  const matches = snapshot.production.takes.filter(t => t.id === span.takeId);
  const t = matches[0];
  if (!t || matches.length !== 1 || t.assetId !== span.assetId || t.shotId !== span.shotId || t.staleReason ||
      t.proposalId !== proposal.id || t.scriptRevision !== proposal.scriptRevision || t.outlineId !== proposal.outlineId ||
      !Number.isSafeInteger(t.sourceInTick) || !Number.isSafeInteger(t.sourceOutTick) || t.sourceInTick < 0 ||
      span.sourceInTick < t.sourceInTick || span.sourceOutTick > t.sourceOutTick)
    throw Error("样片片段或保声来源已失效、归属不明或越过登记窗。");
  return t;
}

/** A local picture replacement can cross take IDs. Its original placement and
 * sound clock must still be a single continuous run, independent of the new picture. */
function checkJoin(left: VideoRenderSpan, right: VideoRenderSpan) {
  const a = originalSpan(left), b = originalSpan(right);
  if (a.timelineEndTick !== b.timelineStartTick || a.takeId !== b.takeId || a.assetId !== b.assetId ||
      a.sourceOutTick !== b.sourceInTick || (a.originClipId ?? a.clipId) !== (b.originClipId ?? b.clipId) ||
      firstNativeSample(left) + audioSampleAtOrAfterTick(a.timelineEndTick) -
        audioSampleAtOrAfterTick(a.timelineStartTick) !== firstNativeSample(right))
    throw Error("镜内剪点的原片、裁窗或保声时钟不连续，请核实每个剪点。");
}

/** Each line is part of the batch digest. A valid composition is still subject
 * to the author's real-time review, including overlays and every hard cut. */
export async function sampleScope(snapshot: Snapshot, ids: readonly string[], resolve: ResolveMedia): Promise<string[]> {
  const proposal = currentDirectorProposal(snapshot.film);
  if (!proposal) throw Error("样片缺少当前导演计划。");
  const { required, joins } = sampleGroups(snapshot, proposal, ids);
  if (!required.length) return [];
  const { activeEpisodeId: episode, takeSelections, takes, episodeOverlays, subtitleDocuments } = snapshot.production;
  if (!episode || !snapshot.episodes.some(e => e.id === episode)) throw Error("样片所属分集已失效。");
  const plan = compileTimeline(snapshot.timeline);
  if (episodeOverlays.filter(o => o.episodeId === episode).length > 1) throw Error("样片 V2 绑定不唯一。");
  const overlay = compileCurrentOverlay(snapshot);
  const frameTicks = ticksPerFrame(plan.frameRate);
  const composition = digest({
    project: snapshot.project.id, revision: snapshot.revision, episode, proposal: proposal.id, plan,
    overlay: overlay?.document, subtitles: subtitleDocuments.filter(s => s.episodeId === episode),
  });
  const verify = sampleMedia(snapshot, resolve);
  const samples: string[] = [];
  let lastEnd: number | undefined;
  for (const i of required) {
    const shot = proposal.shots[i]!;
    const selected = takeSelections.filter(t => t.shotId === shot.id);
    const spans = plan.videoSpans.filter(s => s.shotId === shot.id);
    const first = spans[0], last = spans.at(-1);
    const scene = snapshot.scenes.filter(s => s.id === shot.sceneId);
    if (scene.length !== 1 || scene[0]?.episodeId !== episode ||
        !first || !last || selected.length !== 1 || !selected[0]?.takeId ||
        !spans.some(s => s.takeId === selected[0]!.takeId) ||
        last.outputStartFrame + last.outputFrames - first.outputStartFrame < 2)
      throw Error("同段缺有效动态样片，请先逐镜试制并采用、连看。");
    if (joins.has(i) && first.timelineStartTick !== lastEnd)
      throw Error("同段样片未按当前导演顺序直接相接。");
    lastEnd = last.timelineEndTick;
    const usedUntil = new Map<string, number>();
    let previousPicture: string | undefined;
    for (const [n, span] of spans.entries()) {
      if (isRetimed(span.retime) || plan.transitions.some(t => t.leftClipId === span.clipId || t.rightClipId === span.clipId))
        throw Error("样片需原速连看，变速、定格或叠化片段不能作为单一来源。");
      if (n) checkJoin(spans[n-1]!, span);
      const take = registeredTake(snapshot, proposal, span);
      const picture = await verify(span.assetId, "video", take.sourceOutTick);
      if ((usedUntil.get(picture) ?? 0) > span.sourceInTick)
        throw Error("同镜同一来源出现倒退或重叠，不能确认为连续动作样片。");
      if (previousPicture === picture && usedUntil.get(picture) !== span.sourceInTick)
        throw Error("同一来源的相邻取段跳过了画面，无法核实动作连续性。");
      usedUntil.set(picture, span.sourceOutTick);
      previousPicture = picture;
      assertWindowSourceAllowed(snapshot.film.revisionCards, {
        ...take, sourceInTick: span.sourceInTick, sourceOutTick: span.sourceOutTick,
      }, snapshot.assets, takes);
      const original = originalSpan(span);
      const soundTake = registeredTake(snapshot, proposal, original);
      const sound = await verify(original.assetId, "video", soundTake.sourceOutTick);
      const lock = span.lockedSource;
      if (lock && (lock.sha256 !== sound || lock.sourceInTick < soundTake.sourceInTick ||
          lock.sourceOutTick > soundTake.sourceOutTick))
        throw Error("样片保声原片摘要或登记窗不符。");
      const start = span.outputStartFrame, end = start + span.outputFrames;
      const layers = overlay?.document.clips.filter(c => c.timelineStartTick < span.timelineEndTick &&
        c.timelineEndTick > span.timelineStartTick) ?? [];
      const audio = plan.audioSpans.filter(a => a.timelineStartTick < span.timelineEndTick && a.timelineEndTick > span.timelineStartTick);
      const mix = [];
      for (const a of audio) mix.push(await verify(a.assetId, "audio", a.sourceOutTick));
      for (const layer of layers) await verify(layer.assetId, layer.kind === "still" ? "image" : "video", layer.sourceOutTick);
      const seal = digest({ composition, shot, selected, span, take, picture, soundTake, sound, mix, layers });
      samples.push([
        `镜 ${i+1} · 段 ${n+1}/${spans.length} · 主帧 [${start},${end}) · ${span.outputFrames}帧 · 1×`,
        `候选 ${take.id} · 源 [${span.sourceInTick},${span.sourceOutTick}) tick · ${picture}`,
        ...(n || joins.has(i) ? [`核剪点 ${start-1}→${start}`] : []),
        ...(lock && span.nativeAudio?.gain ? [`保声 ${sound.slice(0,12)}`] : []),
        ...layers.map(c => `V2 ${c.sha256.slice(0,12)} 覆盖主帧 [${Math.max(start,c.timelineStartTick/frameTicks)},${Math.min(end,c.timelineEndTick/frameTicks)})，请连看合成画面核对遮挡`),
        `段摘要 ${seal}`,
      ].join(" · "));
    }
  }
  return samples;
}
