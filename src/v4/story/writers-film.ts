import { compileAnimatic, estimateBeatSeconds } from "../director";
import {
  validateDirectorProposal, validateFilmOutline, validatePlannedSceneLocations,
  type DirectorProposal, type DirectorShot, type FilmBeat, type FilmEntity, type FilmOutline,
} from "../film";
import { frameToTick, secondsToTicks, ticksPerFrame, ticksToSeconds, type FrameRate } from "../timeline";
import type { WriterDraft, WriterShot } from "./writers-room";
import { checkCues, propCues, timingProblems, writerDirection } from "./shot-cues";
import { structuredProps } from "./writer-props";

interface FilmOptions {
  scriptRevision: string;
  episodeId: string;
  frameRate: FrameRate;
  id: () => string;
  targetSeconds: number;
  /** Prior immutable project evidence, only used for exact receipt reconstruction. */
  archive?: FilmOutline;
}

// One action and line share a shot, not necessarily the same instant. The original novel and
// its literal quotes are archived separately from these newly adapted lines.
function scriptLine(shot: WriterShot) {
  if (!shot.line) return shot.action;
  const action = /[。！？!?…]$/u.test(shot.action) ? shot.action : shot.action + "。";
  return action + shot.speaker + "：“" + shot.line + "”";
}

export function writerScript(draft: WriterDraft) {
  return draft.shots.map(scriptLine).join("\n");
}

function plannedBeat(shot: WriterShot, id: string, sceneId: string, sourceStart: number): FilmBeat {
  return {
    id, sceneId, sourceStart, sourceEnd: sourceStart + scriptLine(shot).length,
    kind: shot.line ? "dialogue" : "action", text: shot.line || shot.action, separateShot: true,
  };
}

export function writerTimingProblems(draft: WriterDraft) {
  return draft.shots.flatMap((shot, index) => {
    const duration = estimateBeatSeconds(plannedBeat(shot, "cue", "scene", 0));
    if (shot.timing && shot.line && shot.timing.speech !== "unknown")
      return timingProblems(shot,Math.ceil(duration*1000)).map(m => "第 " + (index+1) + " 镜，" + m);
    if (shot.timing && shot.line && duration > shot.seconds)
      return ["第 " + (index+1) + " 镜开口未定，即使从镜头开始就说，按围读估计也需 " +
        Math.ceil(duration*1000) + " 毫秒，超过本镜时长。"];
    const seconds = Math.ceil(duration);
    return seconds > 8 ? [`第 ${index + 1} 镜的对白约需 ${seconds} 秒，请拆句分镜。`] : [];
  });
}

const lens = { wide: "全景", medium: "中景", close: "近景", insert: "特写" };

function cameraMode(prev: WriterShot | undefined, now: WriterShot): DirectorShot["continuityMode"] {
  if (!prev || prev.location !== now.location) return "cross-scene";
  // Same scene alone cannot justify using the last displayed frame as a new
  // starting image. Require an unchanged angle, framing and focal subject.
  return prev.framing === now.framing && prev.camera === now.camera && prev.focus === now.focus
    ? "same-camera" : "camera-switch";
}

/** Pure conversion. Source offsets refer to the exact result of writerScript().
 * The caller must save that as a new script revision on explicit adoption. */
export function writerFilm(draft: WriterDraft, options: FilmOptions) {
  const { scriptRevision, episodeId, frameRate, id, targetSeconds } = options;
  const script = writerScript(draft);
  const period = ticksPerFrame(frameRate);
  const outline: FilmOutline = { id: id(), scriptRevision, beats: [], scenes: [], entities: [] };
  const proposal: DirectorProposal = { id: id(), scriptRevision, outlineId: outline.id, shots: [] };
  const catalog = new Map<string, FilmEntity>();
  const warnings: string[] = [];
  const identity = (kind: FilmEntity["kind"], name: string) => {
    const key = kind + ":" + name;
    const prior = catalog.get(key);
    if (prior) return prior.id;
    const entity = { id: id(), kind, name };
    catalog.set(key, entity);
    outline.entities.push(entity);
    return entity.id;
  };
  let offset = 0;
  for (const shot of draft.shots) checkCues(shot);
  const structured = structuredProps(draft);
  for (const [index, shot] of draft.shots.entries()) {
    const locationId = identity("location", shot.location);
    const previous = draft.shots[index - 1];
    const mode = cameraMode(previous, shot);
    if (mode === "cross-scene") outline.scenes.push({ id: id(), episodeId, locationId, title: shot.location });
    const sceneId = outline.scenes.at(-1)!.id;
    const characterIds = shot.cast.map(name => identity("character", name));
    const props = propCues(shot).map(cue => identity("prop", cue.key));
    const speakerId = shot.speaker ? identity("character", shot.speaker) : undefined;
    const archived = options.archive?.scriptRevision === scriptRevision &&
      options.archive.beats[index]?.reveal?.show === writerDirection(shot,true);
    const beat: FilmBeat = {
      ...plannedBeat(shot, id(), sceneId, offset),
      characterIds, props,
      ...(speakerId ? { speakerId } : {
        mustShowAction: shot.action, actionSource: "derived" as const, actionForText: shot.action,
      }),
      ...structured(shot, props, characterIds),
      reveal: { show: writerDirection(shot,archived), ...(shot.withhold ? { withhold: shot.withhold } : {}) },
    };
    outline.beats.push(beat);
    offset = beat.sourceEnd + 1;
    const estimated = Math.ceil(estimateBeatSeconds(beat));
    if (estimated > shot.seconds)
      warnings.push(`第 ${index + 1} 镜由 ${shot.seconds} 秒调整为 ${estimated} 秒以容纳对白。`);
    const frames = Math.ceil(secondsToTicks(Math.max(estimated, shot.seconds)) / period);
    proposal.shots.push({
      id: id(), title: shot.title, sceneId, beatIds: [beat.id], durationTick: frameToTick(frames, frameRate),
      lines: speakerId ? [{ beatId: beat.id, speakerId, text: shot.line }] : [],
      referenceEntityIds: [locationId, ...characterIds, ...props],
      category: shot.framing === "insert" ? "insert" : speakerId ? "dialogue" :
        mode === "cross-scene" ? "establishing" : shot.cast.length > 1 ? "multi-actor" : props.length ? "prop" : "action",
      continuityMode: mode,
      cameraIntent: [lens[shot.framing], shot.camera, shot.focus && "焦点在" + shot.focus].filter(Boolean).join("，"),
    });
  }
  validateFilmOutline(outline, script);
  if (draft.shots.some(s => s.timing)) warnings.push(...writerTimingProblems(draft));
  validateDirectorProposal(outline, proposal);
  validatePlannedSceneLocations(outline, proposal);
  const animatic = compileAnimatic(outline, proposal, frameRate, { targetSeconds, maximumShotSeconds: 8 });
  warnings.push(...animatic.issues.map(issue => issue.message));
  return { script, outline, proposal, estimatedSeconds: ticksToSeconds(animatic.totalTicks), warnings };
}
