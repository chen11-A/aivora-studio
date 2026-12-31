import {
  validateDirectorProposal,
  type DirectorProposal,
  type DirectorShot,
  type FilmBeat,
  type FilmOutline,
} from "../film";
import {
  frameToTick,
  requireTick,
  secondsToTicks,
  ticksPerFrame,
  type FrameRate,
} from "../timeline";

export interface DirectorTimingOptions {
  /** Editorial guide only, not a verified provider limit. Atomic beats aren't cut in half. */
  maximumShotSeconds?: number;
  targetSeconds?: number;
  /** Set from a read-through or author edit when available, in the beat's source order. */
  beatDurationSeconds?: Readonly<Record<string, number>>;
}

export interface DirectorOptions extends DirectorTimingOptions {
  id: string;
  frameRate: FrameRate;
}

export interface AnimaticCue {
  beatId: string;
  shotId: string;
  sceneId: string;
  kind: FilmBeat["kind"];
  text: string;
  speakerId?: string;
  sourceStart: number;
  sourceEnd: number;
  startFrame: number;
  endFrame: number;
  startTick: number;
  endTick: number;
  /** A planned cue is not an observation of a recorded performance. */
  evidence: "planned";
}

export interface AnimaticShot {
  shotId: string;
  sceneId: string;
  startFrame: number;
  endFrame: number;
  startTick: number;
  endTick: number;
}

export interface AnimaticIssue {
  code: "unknown-action-actor" | "unknown-location" | "long-shot" | "target-duration";
  message: string;
  beatId?: string;
  shotId?: string;
  sceneId?: string;
}

export interface AnimaticPlan {
  proposalId: string;
  outlineId: string;
  scriptRevision: string;
  frameRate: FrameRate;
  totalFrames: number;
  totalTicks: number;
  evidence: "planned";
  shots: AnimaticShot[];
  cues: AnimaticCue[];
  issues: AnimaticIssue[];
}

/** Read-through estimates, not speech recognition or a promise of voice duration. */
export function estimateBeatSeconds(beat: FilmBeat): number {
  if (beat.kind === "action") return 2;
  // Count East Asian letters separately; group other letters/numbers into words.
  const cjk = beat.text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) ?? [];
  const other = beat.text.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, " ");
  const words = other.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu) ?? [];
  const pauses = beat.text.match(/[，、；。！？,.!?;…]+/gu) ?? [];
  return Math.max(1, cjk.length / 4 + words.length / 2.5 + pauses.length * 0.18 + 0.35);
}

function positiveSeconds(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name}必须是正数`);
  return value;
}

function estimateFrames(beat: FilmBeat, rate: FrameRate, opts: DirectorTimingOptions): number {
  const seconds = positiveSeconds(
    Object.hasOwn(opts.beatDurationSeconds ?? {}, beat.id)
      ? opts.beatDurationSeconds![beat.id]!
      : estimateBeatSeconds(beat),
    "节拍时长",
  );
  return Math.max(1, Math.ceil(secondsToTicks(seconds) / ticksPerFrame(rate)));
}

function maxFrames(rate: FrameRate, opts: DirectorTimingOptions): number {
  return Math.max(
    1, Math.floor(secondsToTicks(positiveSeconds(opts.maximumShotSeconds ?? 8, "镜头时长建议")) / ticksPerFrame(rate)),
  );
}

function entityIds(beat: FilmBeat): string[] {
  return [
    ...(beat.characterIds ?? []), ...(beat.props ?? []),
    ...(beat.speakerId ? [beat.speakerId] : []),
    ...Object.keys(beat.stateBefore ?? {}), ...Object.keys(beat.stateAfter ?? {}),
  ];
}

/** A modest editorial rule: don't merge dialogue with action, change of speaker or actor group.
 * A scene location changes only on the author-defined scene boundary.
 */
function groupKey(beat: FilmBeat): string {
  return JSON.stringify([beat.sceneId, beat.kind, beat.speakerId ?? null, beat.recallAfter ?? null,
    [...new Set(entityIds(beat))].sort()]);
}

function classifyShotCategory(
  beats: readonly FilmBeat[],
  isFirstInScene: boolean,
): NonNullable<DirectorShot["category"]> {
  const first = beats[0]!;
  if (first.kind === "dialogue") return "dialogue";
  const allActors = new Set(beats.flatMap((b) => [...(b.characterIds ?? []), ...(b.speakerId ? [b.speakerId] : [])]));
  const allProps = new Set(beats.flatMap((b) => b.props ?? []));
  const text = beats.map((b) => b.text).join(" ");
  if (isFirstInScene && (/^场次|外景|内景|远景|建立|夜|晨|黄昏|街道|书店|古洞/u.test(text) || allActors.size === 0)) {
    return "establishing";
  }
  if (/沉默|神色|目光|凝视|微怔|皱眉|回头|叹息|表情/u.test(text) && allProps.size === 0 && allActors.size <= 1) {
    return "reaction";
  }
  if (allActors.size >= 2) return "multi-actor";
  if (allProps.size > 0 && allActors.size === 0) return "insert";
  if (allProps.size > 0) return "prop";
  return "action";
}

/** An offline draft from explicitly identified beats. Does not write or expand the story. */
export function proposeDirector(outline: FilmOutline, options: DirectorOptions): DirectorProposal {
  const limit = maxFrames(options.frameRate, options);
  if (options.targetSeconds !== undefined) positiveSeconds(options.targetSeconds, "目标时长");
  const groups: { beats: FilmBeat[]; frames: number }[] = [];
  for (const beat of outline.beats) {
    const frames = estimateFrames(beat, options.frameRate, options);
    const last = groups.at(-1);
    if (last && !beat.separateShot && !last.beats[0]!.separateShot &&
        groupKey(last.beats[0]!) === groupKey(beat) && last.frames + frames <= limit) {
      last.beats.push(beat);
      last.frames += frames;
    } else {
      groups.push({ beats: [beat], frames });
    }
  }
  const seenScenes = new Set<string>();
  const shots: DirectorShot[] = groups.map(({ beats, frames }, idx) => {
    const first = beats[0]!;
    const isFirstInScene = !seenScenes.has(first.sceneId);
    seenScenes.add(first.sceneId);
    const prevSceneId = idx > 0 ? groups[idx - 1]!.beats[0]!.sceneId : undefined;
    const prevKind = idx > 0 ? groups[idx - 1]!.beats[0]!.kind : undefined;
    const continuityMode: NonNullable<DirectorShot["continuityMode"]> =
      idx === 0 || prevSceneId !== first.sceneId
        ? "cross-scene"
        : prevKind === first.kind && first.kind === "action"
          ? "same-camera"
          : "camera-switch";
    const scene = outline.scenes.find((item) => item.id === first.sceneId);
    const refs = [...new Set([
      ...(scene?.locationId ? [scene.locationId] : []),
      ...beats.flatMap(entityIds),
    ])];
    return {
      id: `${options.id}:shot:${first.id}`,
      sceneId: first.sceneId,
      title: first.kind === "dialogue" ? "对白" : "动作",
      category: classifyShotCategory(beats, isFirstInScene),
      continuityMode,
      beatIds: beats.map((beat) => beat.id),
      lines: beats.flatMap((beat) => beat.kind === "dialogue"
        ? [{ beatId: beat.id, speakerId: beat.speakerId ?? "", text: beat.text }]
        : []),
      durationTick: frameToTick(frames, options.frameRate),
      referenceEntityIds: refs,
    };
  });
  const proposal: DirectorProposal = {
    id: options.id, outlineId: outline.id, scriptRevision: outline.scriptRevision, shots,
  };
  validateDirectorProposal(outline, proposal);
  return proposal;
}

/**
 * Extends shot durations to accommodate actual measured temporary or formal speech durations
 * (aligned to exact integer frames + 4-tick audio sample alignment headroom), never speeding up speech.
 */
export function alignProposalToMeasuredAudio(
  outline: FilmOutline,
  proposal: DirectorProposal,
  frameRate: FrameRate,
  newProposalId: string,
  measurements: readonly { shotId: string; beatId: string; durationTick: number }[],
): DirectorProposal {
  const period = ticksPerFrame(frameRate);
  const byBeat = new Map(outline.beats.map((b) => [b.id, b]));
  const measuredMap = new Map<string, number>();
  for (const m of measurements) {
    if (!Number.isSafeInteger(m.durationTick) || m.durationTick <= 0 || measuredMap.has(m.beatId) ||
      !proposal.shots.some(s => s.id === m.shotId && s.lines.some(l => l.beatId === m.beatId))) throw Error("临时录音必须唯一绑定本稿的一句对白。");
    measuredMap.set(m.beatId, m.durationTick);
  }
  const guideFrames: Record<string, number> = Object.assign(Object.create(null), proposal.guideFrames);
  const shots = proposal.shots.map((shot) => {
    let requiredFrames = 0;
    let touched = false;
    for (const beatId of shot.beatIds) {
      const beat = byBeat.get(beatId)!;
      const estFrames = estimateFrames(beat, frameRate, {});
      const measuredTick = measuredMap.get(beatId);
      if (measuredTick !== undefined && measuredTick > 0) {
        touched = true;
        // Add 4 frames (~0.13s @ 30fps) of sample-alignment & natural breath margin so speech never clips.
        const measuredFrames = Math.ceil(measuredTick / period) + 4;
        guideFrames[beatId] = Math.max(estFrames, measuredFrames);
        requiredFrames += guideFrames[beatId]!;
      } else {
        requiredFrames += Math.max(estFrames, guideFrames[beatId] ?? 0);
      }
    }
    const nextTick = touched ? Math.max(shot.durationTick, frameToTick(requiredFrames, frameRate)) : shot.durationTick;
    return { ...shot, durationTick: nextTick };
  });
  const nextProposal: DirectorProposal = {
    ...proposal,
    id: newProposalId,
    guideFrames,
    shots,
  };
  validateDirectorProposal(outline, nextProposal);
  return nextProposal;
}

/** Compile current authored intent onto the shared integer timeline. No audio/video is fabricated.
 * Edited shot duration can exceed the read-through estimates. Never hide an undersized shot
 * by compressing or dropping dialogue. Re-estimate from measured read-through if needed.
 */
export function compileAnimatic(
  outline: FilmOutline, proposal: DirectorProposal, frameRate: FrameRate,
  options: DirectorTimingOptions = {},
): AnimaticPlan {
  validateDirectorProposal(outline, proposal);
  const period = ticksPerFrame(frameRate);
  const limit = maxFrames(frameRate, options);
  const byId = new Map(outline.beats.map((beat) => [beat.id, beat]));
  const shots: AnimaticShot[] = [];
  const cues: AnimaticCue[] = [];
  const issues: AnimaticIssue[] = [];
  const unknownScenes = new Set<string>();
  let frame = 0;
  for (const shot of proposal.shots) {
    const shotFrames = requireTick(shot.durationTick, "镜头时长") / period;
    if (!Number.isSafeInteger(shotFrames) || shotFrames <= 0) throw new RangeError("镜头时长必须对齐整帧");
    const shotEnd = frame + shotFrames;
    const members = shot.beatIds.map((id) => byId.get(id)!);
    const timing = members.map((beat) => Math.max(estimateFrames(beat, frameRate, options),
      Object.hasOwn(proposal.guideFrames ?? {}, beat.id) ? proposal.guideFrames![beat.id]! : 0));
    if (timing.reduce((sum, n) => sum + n, 0) > shotFrames) {
      throw new RangeError(`镜头 ${shot.id} 的时长不足以容纳计划节拍，请延长镜头或核对朗读时长`);
    }
    if (shotFrames > limit) issues.push({
      code: "long-shot", shotId: shot.id,
      message: "镜头超过建议时长；请确认表演节奏或按自然动作点拆分，未截断事件。",
    });
    if (!outline.scenes.find((scene) => scene.id === shot.sceneId)?.locationId && !unknownScenes.has(shot.sceneId)) {
      unknownScenes.add(shot.sceneId);
      issues.push({ code: "unknown-location", sceneId: shot.sceneId, message: "场次尚未指定地点，无法确认空间连续性。" });
    }
    let cueFrame = frame;
    members.forEach((beat, i) => {
      if (beat.kind === "action" && !(beat.characterIds?.length || beat.props?.length)) {
        issues.push({ code: "unknown-action-actor", beatId: beat.id, shotId: shot.id, message: "动作的角色或道具尚未明确；请人工核对，不自动猜测。" });
      }
      const endFrame = cueFrame + timing[i]!;
      cues.push({
        beatId: beat.id, shotId: shot.id, sceneId: shot.sceneId, kind: beat.kind, text: beat.text,
        sourceStart: beat.sourceStart, sourceEnd: beat.sourceEnd,
        ...(beat.speakerId ? { speakerId: beat.speakerId } : {}),
        startFrame: cueFrame, endFrame, startTick: frameToTick(cueFrame, frameRate),
        endTick: frameToTick(endFrame, frameRate), evidence: "planned",
      });
      cueFrame = endFrame;
    });
    shots.push({
      shotId: shot.id, sceneId: shot.sceneId, startFrame: frame, endFrame: shotEnd,
      startTick: frameToTick(frame, frameRate), endTick: frameToTick(shotEnd, frameRate),
    });
    frame = shotEnd;
  }
  const totalTicks = frameToTick(frame, frameRate);
  if (options.targetSeconds !== undefined) {
    const requested = secondsToTicks(positiveSeconds(options.targetSeconds, "目标时长"));
    if (Math.abs(totalTicks - requested) >= period) {
      issues.push({ code: "target-duration", message: "估计时长与目标不同；请看片后调整镜头，不强行压缩对白或补定格。" });
    }
  }
  return {
    proposalId: proposal.id, outlineId: outline.id, scriptRevision: outline.scriptRevision,
    frameRate: { ...frameRate }, totalFrames: frame, totalTicks,
    evidence: "planned", shots, cues, issues,
  };
}
