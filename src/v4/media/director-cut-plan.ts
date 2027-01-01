import { audioSampleAtOrAfterTick as sampleCeil, ticksPerFrame, TICKS_PER_SECOND } from "../timeline/time";
import type { MediaFrameRate, MediaProbe } from "./types";

/** Paths, registered source ranges and the reaction permission come from the
 * host, never from a model reply. All source frame numbers are absolute,
 * zero-based in the decoded CFR source. Right boundaries are exclusive. */
export interface DirectorCutSource {
  takeId: string;
  sha256: string;
  path: string;
  sourceInTick: number;
  sourceOutTick: number;
  reactionOnly?: boolean;
}
export interface DirectorCrop {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Linear vertical follow, over the selected native frames. */
  endY?: number;
}
export interface DirectorAudioCut { source: number; start: number; end: number }
export interface DirectorVideoCut extends DirectorAudioCut {
  role: "action" | "reaction" | "dialogue";
  crop?: DirectorCrop;
  reuseReason?: string;
}
export interface DirectorCutPlan {
  video: readonly DirectorVideoCut[];
  audio: readonly DirectorAudioCut[];
}
export interface DirectorCutInput {
  sources: readonly DirectorCutSource[];
  plan: DirectorCutPlan;
  targetFrames: number;
  frameRate: MediaFrameRate;
  width: number;
  height: number;
}

interface SourceRecord extends Omit<DirectorCutSource, "path"> {
  frameRate: MediaFrameRate;
  width: number;
  height: number;
  frameCount: number;
  videoStartTick: number;
  audioStartTick?: number;
}
interface Timing {
  sourceInTick: number;
  sourceOutTick: number;
  outputStartTick: number;
  outputEndTick: number;
}
export interface DirectorPictureSpan extends DirectorVideoCut, Timing {
  outputStartFrame: number;
  outputEndFrame: number;
  firstVisibleFrame: number;
  lastVisibleFrame: number;
}
export interface DirectorSoundSpan extends DirectorAudioCut, Timing {
  /** Sample indexes after 48 kHz conversion relative to this stream's first sample. */
  sourceStartSample: number;
  sourceEndSample: number;
  outputStartSample: number;
  outputEndSample: number;
}
export interface DirectorCutMapping {
  version: 1;
  ticksPerSecond: number;
  audioSampleRate: 48000;
  width: number;
  height: number;
  frameRate: MediaFrameRate;
  targetFrames: number;
  durationTick: number;
  sources: SourceRecord[];
  video: DirectorPictureSpan[];
  audio: DirectorSoundSpan[];
  reviewNotes: string[];
}

const natural = (v: number) => Number.isSafeInteger(v) && v >= 0;
const pixels = (v: number) => natural(v) && v > 0 && v <= 8192;
const rate = (r: MediaFrameRate) => ({ num: r.num, den: r.den });

function sourceRecord(s: DirectorCutSource, probe: MediaProbe): SourceRecord {
  const v = probe?.video;
  if (!s || !v?.constantFrameRate || probe.kind !== "video" ||
      !pixels(v.width) || !pixels(v.height) || !natural(v.frameCount) ||
      !Number.isSafeInteger(v.startTick) || v.frameCount * ticksPerFrame(v.frameRate) !== probe.durationTick ||
      typeof s.takeId !== "string" || !s.takeId.trim() ||
      typeof s.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(s.sha256) ||
      !natural(s.sourceInTick) || !natural(s.sourceOutTick) ||
      s.sourceInTick >= s.sourceOutTick || s.sourceOutTick > probe.durationTick ||
      (s.reactionOnly !== undefined && typeof s.reactionOnly !== "boolean")) {
    throw Error("精剪原片身份、帧率或授权源区间无效。");
  }
  return {
    takeId: s.takeId, sha256: s.sha256, sourceInTick: s.sourceInTick, sourceOutTick: s.sourceOutTick,
    reactionOnly: !!s.reactionOnly, frameRate: rate(v.frameRate), width: v.width, height: v.height,
    frameCount: v.frameCount, videoStartTick: v.startTick,
    ...(probe.audio ? { audioStartTick: probe.audio.startTick } : {}),
  };
}

function timing(cut: DirectorAudioCut, sources: SourceRecord[], outputStartTick: number): Timing {
  const item = sources[cut?.source];
  if (!item || !natural(cut.source) || !natural(cut.start) || !natural(cut.end) ||
      cut.end <= cut.start || cut.end > item.frameCount) throw Error("精剪片段的素材序号或源帧范围无效。");
  const step = ticksPerFrame(item.frameRate);
  const sourceInTick = cut.start * step, sourceOutTick = cut.end * step;
  const outputEndTick = outputStartTick + (sourceOutTick - sourceInTick);
  if (sourceInTick < item.sourceInTick || sourceOutTick > item.sourceOutTick || !natural(outputEndTick))
    throw Error("精剪片段超出已核对的源区间。");
  return { sourceInTick, sourceOutTick, outputStartTick, outputEndTick };
}

function cropFor(c: DirectorVideoCut, item: SourceRecord, w: number, h: number): DirectorCrop | undefined {
  const box: DirectorCrop = c.crop === undefined ? { x: 0, y: 0, width: item.width, height: item.height } : c.crop;
  if (!box || !natural(box.x) || !natural(box.y) || !pixels(box.width) || !pixels(box.height) ||
      box.width * h !== box.height * w || box.x + box.width > item.width || box.y + box.height > item.height ||
      (box.endY !== undefined && (!natural(box.endY) || box.endY + box.height > item.height ||
        (c.end - c.start === 1 && box.endY !== box.y)))) throw Error("精剪取景超出原片、比例不符或跟随终点无效。");
  if (box.width === item.width && box.height === item.height) return;
  return { x: box.x, y: box.y, width: box.width, height: box.height,
    ...(box.endY === undefined ? {} : { endY: box.endY }) };
}

function sourceFrameAt(span: Timing, tick: number, step: number) {
  return Math.floor((span.sourceInTick + (tick - span.outputStartTick)) / step);
}

function addPictures(m: DirectorCutMapping, cuts: DirectorCutPlan["video"]) {
  const frame = ticksPerFrame(m.frameRate);
  let cursor = 0, reaction = 0, reused = 0;
  for (const cut of cuts) {
    const t = timing(cut, m.sources, cursor);
    const { source, start, end, role, reuseReason } = cut;
    const item = m.sources[source]!;
    if ((role !== "action" && role !== "reaction" && role !== "dialogue") ||
        (reuseReason !== undefined && (typeof reuseReason !== "string" || !reuseReason.trim() || reuseReason.length > 500)))
      throw Error("请核对画面用途和复用说明。");
    const crop = cropFor(cut, item, m.width, m.height);
    if (item.reactionOnly) {
      if (role !== "reaction" || !crop || !reuseReason)
        throw Error("相邻镜只可插入裁近的反应画面，需说明复用理由。");
      reaction += t.sourceOutTick - t.sourceInTick;
      if (reaction * 2 > m.durationTick) throw Error("反应画面超过目标镜一半，需另行编排。");
      m.reviewNotes.push("相邻镜反应复用，需核对眼神、持物和重复表演。");
    }
    const step = ticksPerFrame(item.frameRate);
    for (const prior of m.video) {
      if (prior.source !== source || start >= prior.end) continue;
      // Reordered close-ups are an explicit review exception in this
      // derivative only. Never permit repeated action or reaction footage.
      const overlap = Math.max(0, Math.min(end, prior.end) - Math.max(start, prior.start));
      reused += overlap * step;
      if (role !== "dialogue" || !crop || !reuseReason || prior.role !== "action" ||
          (prior.crop && prior.crop.width <= crop.width) || reused > TICKS_PER_SECOND / 4)
        throw Error("精剪不得重复或回跳同一动作，仅可说明理由后试排独立对白近景。");
      m.reviewNotes.push("对白近景使用较早时段" + (overlap ? "，重用 " + overlap + " 个源帧" : "") +
        "，需核对裁区内动作是否重复。");
    }
    // Snap cumulative boundaries, never round the length of each cut separately.
    const outputStartFrame = Math.ceil(cursor / frame), outputEndFrame = Math.ceil(t.outputEndTick / frame);
    if (outputStartFrame >= outputEndFrame) throw Error("精剪片段在项目帧格中不可见。");
    m.video.push({
      source, start, end, role, ...(crop ? { crop } : {}), ...(reuseReason ? { reuseReason } : {}),
      ...t, outputStartFrame, outputEndFrame,
      firstVisibleFrame: sourceFrameAt(t, outputStartFrame * frame, step),
      lastVisibleFrame: sourceFrameAt(t, (outputEndFrame - 1) * frame, step),
    });
    cursor = t.outputEndTick;
  }
  if (cursor !== m.durationTick) throw Error("精剪画面与目标时长不一致，不能补帧或暗中变速。");
}

function addSound(m: DirectorCutMapping, cuts: DirectorCutPlan["audio"], probes: readonly MediaProbe[]) {
  let cursor = 0;
  for (const cut of cuts) {
    const t = timing(cut, m.sources, cursor);
    const { source, start, end } = cut;
    const item = m.sources[source]!, audio = probes[source]!.audio;
    if (item.reactionOnly || !audio || !Number.isSafeInteger(audio.startTick))
      throw Error("不可使用相邻反应镜的声音或缺失音轨。");
    if (m.audio.some(s => s.source === source && start < s.end && end > s.start))
      throw Error("精剪原声不可重复播放。");
    const shift = audio.startTick - item.videoStartTick;
    if (t.sourceInTick < shift || t.sourceOutTick - shift > audio.durationTick)
      throw Error("原声音轨没有覆盖所选区间。");
    const outputStartSample = sampleCeil(cursor), outputEndSample = sampleCeil(t.outputEndTick);
    const sourceStartSample = sampleCeil(t.sourceInTick - shift);
    const sourceEndSample = sourceStartSample + (outputEndSample - outputStartSample);
    if (sourceEndSample > sampleCeil(t.sourceOutTick - shift)) throw Error("原声采样格不匹配，无法原速覆盖所选区间。");
    m.audio.push({ source, start, end, ...t, sourceStartSample, sourceEndSample, outputStartSample, outputEndSample });
    cursor = t.outputEndTick;
  }
  if (cursor !== m.durationTick) throw Error("精剪原声与目标时长不一致，禁止静音补尾。");
  for (const v of m.video) {
    if (v.role !== "dialogue") continue;
    for (const a of m.audio) {
      if (a.outputStartTick >= v.outputEndTick || a.outputEndTick <= v.outputStartTick) continue;
      if (a.source !== v.source || a.sourceInTick - a.outputStartTick !== v.sourceInTick - v.outputStartTick)
        throw Error("对白近景与同期声音不对应。");
    }
  }
}

export function compileDirectorCut(input: DirectorCutInput, probes: readonly MediaProbe[]): DirectorCutMapping {
  const { sources, plan, width, height, targetFrames, frameRate } = input;
  const durationTick = targetFrames * ticksPerFrame(frameRate);
  if (!pixels(width) || !pixels(height) || width % 2 || height % 2 || !natural(targetFrames) ||
      !durationTick || !natural(durationTick) ||
      !Array.isArray(sources) || sources.length < 1 || sources.length > 2 ||
      sources.length !== probes.length || !Array.isArray(plan?.video) || !Array.isArray(plan.audio) ||
      !plan.video.length || !plan.audio.length || plan.video.length > 32 || plan.audio.length > 32)
    throw Error("请核对精剪尺寸、帧数、来源和分段数量。");
  const records = sources.map((s, i) => sourceRecord(s, probes[i]!));
  if (new Set(records.map(s => s.takeId)).size !== records.length ||
      new Set(records.map(s => s.sha256)).size !== records.length)
    throw Error("重复来源不能作为独立原片。");
  const mapping: DirectorCutMapping = {
    version: 1, width, height, frameRate: rate(frameRate), targetFrames, durationTick,
    ticksPerSecond: TICKS_PER_SECOND, audioSampleRate: 48000, sources: records,
    video: [], audio: [], reviewNotes: [],
  };
  addPictures(mapping, plan.video);
  addSound(mapping, plan.audio, probes);
  mapping.reviewNotes = [...new Set(mapping.reviewNotes)];
  return mapping;
}

/** Decode the exact registered input frame at any output frame, including
 * the phase of a cut between project frames. No file paths in saved evidence. */
export function directorCutFrameAt(mapping: DirectorCutMapping, outputFrame: number) {
  const span = mapping.video.find(v => v.outputStartFrame <= outputFrame && outputFrame < v.outputEndFrame);
  if (!natural(outputFrame) || !span) throw Error("目标帧不在精剪范围内。");
  const source = mapping.sources[span.source]!;
  const sourceFrame = sourceFrameAt(span, outputFrame * ticksPerFrame(mapping.frameRate), ticksPerFrame(source.frameRate));
  const box = span.crop;
  const y = box && box.endY !== undefined ?
    Math.floor(box.y + (box.endY - box.y) * (sourceFrame - span.start) / Math.max(1, span.end - span.start - 1) + 0.5) : box?.y ?? 0;
  return { takeId: source.takeId, sha256: source.sha256, sourceFrame, role: span.role,
    ...(box ? { crop: { x: box.x, y, width: box.width, height: box.height } } : {}) };
}
