import { TICKS_PER_SECOND } from "../timeline/time";
import type { DirectorCrop, DirectorCutPlan, DirectorVideoCut } from "./director-cut-plan";

/** The model nominates windows and framing centres, not executable filters.
 * Frame numbers are absolute, zero based, exclusive out, on each source's clock. */
export type FineChoice = {
  strategy: "reorder" | "keep" | "missing";
  actionStart: number; actionEnd: number;
  reactionStart: number; reactionEnd: number;
  dialogueStart: number; dialogueEnd: number;
  reactionX: number; actionX: number; faceX: number; objectY: number;
};
interface Track {
  fps: number;
  frames: number;
  width: number;
  height: number;
  speechStart: number | null;
  speechEnd: number | null;
}
interface Windows {
  actionIn: number;
  actionOut: number;
  speechIn: number;
  speechOut: number;
  first: number;
  second: number;
}
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}
function windowValid(first: number, end: number, frames: number) {
  return Number.isSafeInteger(first) && Number.isSafeInteger(end) && first >= 0 && end > first && end <= frames;
}
function checkTrack(track: Track) {
  if (!track || ![track.fps, track.frames, track.width, track.height].every(n => Number.isSafeInteger(n) && n > 0) ||
      TICKS_PER_SECOND % track.fps !== 0 || track.width > 8192 || track.height > 8192 ||
      track.frames > track.fps * 60) throw Error("请使用一分钟内、整帧率的两条原片。");
  if ((track.speechStart !== null || track.speechEnd !== null) &&
      (track.speechStart === null || track.speechEnd === null ||
        !windowValid(track.speechStart, track.speechEnd, track.frames)))
    throw Error("声点依据缺失一端或越过原片。");
}

// Use full aspect-ratio units. An odd native height is intentional and is
// supported by the renderer before its final YUV420 conversion.
function box(track: Track, ratio: number, x: number, y = 0): DirectorCrop {
  const { width: w, height: h } = track;
  const units = gcd(w, h);
  const k = clamp(Math.round(units * ratio), 1, units);
  const width = k * (w / units), height = k * (h / units);
  return { width, height, x: clamp(Math.round(x * w - width / 2), 0, w - width),
    y: clamp(Math.round(y * h), 0, h - height) };
}
function framing(prev: Track, cur: Track, c: FineChoice) {
  const first = box(prev, 0.63, c.reactionX);
  const second = box(prev, 0.52, c.reactionX);
  const face = box(cur, clamp(c.objectY - 0.06, 0.5, 0.59), c.faceX);
  // Keep the prop and the actor inside the action frame. Shift the vertical
  // crop back towards the face during the lift, without creating new pixels.
  const action = box(cur, Math.max(0.8, Math.abs(c.faceX - c.actionX) + 0.2), (c.actionX + c.faceX) / 2);
  action.y = clamp(Math.round(c.objectY * cur.height - action.height * 0.89), 0, cur.height - action.height);
  action.endY = Math.min(action.y, Math.round(cur.height * 0.01));
  if (first.width >= prev.width || second.width >= prev.width || action.width <= face.width)
    throw Error("原片画幅无法同时给出反应和更紧的对白取景。");
  return { first, second, face, action };
}

export class ActionVoiceConflict extends Error {}

function solveWindows(prev: Track, cur: Track, c: FineChoice, notes: string[], reduceReplay: boolean): Windows {
  const { frames, fps } = cur;
  const voiceIn = cur.speechStart ?? c.dialogueStart;
  const voiceOut = cur.speechEnd ?? c.dialogueEnd;
  if (cur.speechStart === null) notes.push("未找到稳定声点，按建议对白窗试排，请听完整首尾。");
  else notes.push("本镜声带能量窗 [" + voiceIn + ", " + voiceOut + ") 优先，未经逐字识别。");
  if (prev.speechEnd === null) notes.push("前镜缺少稳定声点，反应裁区是否有口型仍需看片。");
  const reactionIn = Math.max(c.reactionStart, prev.speechEnd ?? 0);
  const common = gcd(fps, prev.fps);
  // A reaction piece is an integer number of frames on BOTH native clocks.
  const from = prev.fps / common, to = fps / common;
  const available = Math.min(Math.floor((c.reactionEnd - reactionIn) / from), Math.floor(frames / (2 * to)));
  if (available < 1) throw Error("前镜说话结束后没有足够的同帧格反应素材。");
  const maxOverlap = Math.floor(fps / 4);
  const minAction = Math.max(2, Math.ceil(fps / 3));
  if (c.actionEnd - c.actionStart < minAction) throw Error("动作依据不足三分之一秒，无法交代连续动作。");
  if (voiceOut >= frames) throw Error("对白直至原片结束，无法绕开对白移动原声剪点。");
  if (c.actionEnd - Math.max(c.actionStart, voiceOut - maxOverlap) < minAction)
    throw new ActionVoiceConflict("原片的可用动作与对白重合过多，无法先交代动作再接对白近景。");

  // R + A + (speechOut - speechIn) = total. The whole original sound is
  // rotated at speechOut; the frame under every dialogue sample stays synced.
  // Prefer a small quiet tail, one short anticipatory syllable over the
  // listener and two different reaction framings when there is enough room.
  const tail = Math.max(1, Math.round(fps * 0.05));
  const preferredIn = clamp(c.dialogueStart, voiceIn, voiceIn + Math.round(fps * 0.08));
  const preferredOut = reduceReplay ? voiceOut : clamp(c.dialogueEnd, voiceOut + tail, voiceOut + 2 * tail);
  const minReaction = Math.max(1, Math.ceil(common / 4));
  let best: Windows | undefined;
  let bestCost = Infinity;
  const firstIn = Math.max(0, voiceIn - Math.floor(fps / 4));
  const lastIn = Math.min(voiceIn + Math.floor(fps / 8), voiceOut - 1);
  // Include endpoints and model/voice boundaries; no frame-rate-dependent
  // Cartesian search over the full source footage.
  for (const speechOut of new Set([voiceOut, voiceOut + tail, preferredOut, voiceOut + 2 * tail])) {
    if (speechOut >= frames) continue;
    const actionIn = Math.max(c.actionStart, speechOut - maxOverlap);
    const maxAction = c.actionEnd - actionIn;
    if (maxAction < minAction) continue;
    const inMin = Math.max(firstIn, speechOut - frames + minAction + to);
    const inMax = Math.min(lastIn, speechOut - frames + maxAction + available * to);
    for (let speechIn = inMin; speechIn <= inMax; speechIn++) {
      const gap = frames - speechOut + speechIn;
      const need = Math.max(1, Math.ceil((gap - maxAction) / to), Math.ceil((speechIn - voiceIn + 1) / to));
      const capacity = Math.min(available, Math.floor((gap - minAction) / to));
      if (need > capacity) continue;
      const lead = Math.max(minReaction, Math.ceil((speechIn - voiceIn + 1) / to));
      // Keep the suggested action for as long as possible. Allow only enough
      // extra listener frames to give both inserts a readable duration.
      const preferredCount = Math.max(need, minReaction + lead);
      const count = clamp(preferredCount, need, capacity);
      const first = count >= minReaction + lead ? clamp(Math.round(count * 0.45), minReaction, count - lead) : 0;
      const second = count - first;
      const length = gap - count * to;
      const start = actionIn + Math.ceil((maxAction - length) / 2);
      const cost = 5 * Math.abs(speechOut - preferredOut) + 3 * Math.abs(speechIn - preferredIn) +
        Math.abs(count - preferredCount) * to + (first ? 0 : minReaction * to);
      if (cost < bestCost) {
        bestCost = cost;
        best = { actionIn: start, actionOut: start + length, speechIn, speechOut, first: first * from, second: second * from };
      }
    }
  }
  if (!best) throw Error("动作窗、对白与可用反应长度无法原速拼满本镜。保留原片，需补足缺少的连续素材。");
  if (best.actionIn !== c.actionStart || best.actionOut !== c.actionEnd)
    notes.push("建议动作窗缩至 [" + best.actionIn + ", " + best.actionOut + ")，请复核接触与落幅是否仍可见。");
  if (!best.first) notes.push("反应素材不足两次插入，仅保留对白前反应，请核对首切。");
  notes.push("只重排本镜原声，分界在原片第 " + best.speechOut + " 帧，复听剪点、环境声与尾音。");
  return best;
}

/** Only for complete original sources ordered [previous, current]. A registered
 * sub-window must be checked separately by the host, never inferred here. */
export function solveFine(input: { tracks: readonly Track[]; choice: FineChoice; reduceReplay?: boolean }): { plan: DirectorCutPlan; notes: string[] } {
  const { tracks, choice: c } = input;
  const [prev, cur] = tracks;
  if (tracks.length !== 2 || !prev || !cur) throw Error("请按前镜、本镜顺序提供两条原片。");
  if (c.strategy === "missing") throw Error("审片指出缺少必要动作或反应，不能用重复画面冒充缺失素材。");
  checkTrack(prev);
  checkTrack(cur);
  if (cur.width * 9 !== cur.height * 16 || cur.frames * 30 % cur.fps !== 0)
    throw Error("当前试剪需 16:9 本镜，原长必须能对齐 30 帧项目。");
  if (c.strategy === "keep") {
    const whole = { source: 1, start: 0, end: cur.frames };
    return { plan: { video: [{ ...whole, role: "action" }], audio: [whole] }, notes: ["保留本镜完整原片与原声。"] };
  }
  const noDialogueEstimate = c.dialogueStart === 0 && c.dialogueEnd === 0 && cur.speechStart !== null;
  if (c.strategy !== "reorder" || !windowValid(c.actionStart, c.actionEnd, cur.frames) ||
      (!noDialogueEstimate && !windowValid(c.dialogueStart, c.dialogueEnd, cur.frames)) ||
      !windowValid(c.reactionStart, c.reactionEnd, prev.frames))
    throw Error("请核对建议动作、反应及对白的原片帧范围。");
  if (![c.reactionX, c.actionX, c.faceX, c.objectY].every(v => Number.isFinite(v) && v >= 0 && v <= 1))
    throw Error("人物和道具坐标应在原片范围内。");
  if (prev.width * cur.height !== prev.height * cur.width)
    throw Error("两镜画幅不一致，需先确认反应近景的取景范围。");
  const notes: string[] = [];
  const w = solveWindows(prev, cur, c, notes, input.reduceReplay === true);
  const box = framing(prev, cur, c);
  if (box.face.height >= c.objectY * cur.height) notes.push("道具可能进入对白近景，需核对是否提前出现或重复拿取。");
  const video: DirectorVideoCut[] = [];
  const split = c.reactionEnd - w.second;
  if (w.first) video.push({ source: 0, start: split - w.first, end: split, crop: box.first,
    role: "reaction", reuseReason: "承接前镜视线，省略未拍清的中间动作，不据此认定动作完成。" });
  video.push({ source: 1, start: w.actionIn, end: w.actionOut, role: "action", crop: box.action });
  video.push({ source: 0, start: split, end: c.reactionEnd, crop: box.second, role: "reaction",
    reuseReason: "插入对方倾听反应，与前一取景分开，核对是否重复表演。" });
  video.push({ source: 1, start: w.speechIn, end: w.speechOut, role: "dialogue", crop: box.face,
    reuseReason: "保留原句同期近景，只取说话人脸部，需复核画面没有重复道具动作。" });
  return {
    plan: { video, audio: [{ source: 1, start: w.speechOut, end: cur.frames }, { source: 1, start: 0, end: w.speechOut }] },
    notes,
  };
}
