import { ticksToSeconds } from "../timeline";
export const phases = {
  unknown: "看不清", closed: "合书", open: "书已摊开", corner: "摊开书页下仅露纸角", approach: "留缝靠近", page: "触书页", touch: "触纸角",
  grip: "夹住", pull: "沿页平移", held: "停稳仍夹持", lifted: "向上掀起", slipped: "滑落或重夹",
  retreat: "指腹退回", released: "松手", reach: "松手后回探", resting: "松手后纸面停留",
  door: "门轴可见", ticket: "票与手记并置",
};
export const supportHands = { unknown:"看不清", left:"左手", right:"右手", both:"双手", none:"可见无人扶页" };
export const arrivals = { unknown:"待核", present:"入镜时已在场", enters:"看到入画动作", off:"未见人物入画" };
export const markerNames = {
  spineTop: "书脊上端", spineBottom: "书脊下端", edgeTop: "压页外沿上端", edgeBottom: "压页外沿下端",
  corner: "纸角", finger: "指腹或夹持点", safeA: "保护区左上", safeB: "保护区右下",
};
export type Mark = keyof typeof markerNames;
export type Point = [number, number];
export interface Observation {
  frame: number;
  attempt: number;
  phase: keyof typeof phases;
  anchor: string;
  visibility: "unknown" | "clear" | "finger" | "sheet" | "reflection";
  marks: Partial<Record<Mark, Point>>;
  // Measured sheet length in page widths. It cannot be recovered from a partially visible sheet.
  length: number | null;
  angle: number | null;
  crossing: number | null;
  hinge: "unknown" | "left" | "right";
  bell: "unknown" | "hit" | "tail" | "none";
  // Action annotations and physical support can coexist on the same presentation frame.
  supportHand?: keyof typeof supportHands;
  supporterId?: string;
  arrival?: keyof typeof arrivals;
  entrantId?: string;
  entranceCue?: string;
  note: string;
}

export function emptyObservation(frame: number): Observation {
  return { frame, attempt: 1, phase: "unknown", visibility: "unknown", anchor: "", marks: {},
    length: null, angle: null, crossing: null, hinge: "unknown", bell: "unknown", note: "" };
}
export function validateObservation(o: Observation) {
  if (!o || !Object.hasOwn(phases, o.phase) || !Number.isSafeInteger(o.frame) || o.frame < 0 ||
      !Number.isSafeInteger(o.attempt) || o.attempt < 1 ||
      typeof o.anchor !== "string" || o.anchor.length > 300 || typeof o.note !== "string" || o.note.length > 500 ||
      !["unknown", "clear", "finger", "sheet", "reflection"].includes(o.visibility) ||
      !["unknown", "left", "right"].includes(o.hinge) || !["unknown", "none", "hit", "tail"].includes(o.bell))
    throw Error("请核对观察帧、尝试编号和可见依据");
  if ((o.supportHand !== undefined && (typeof o.supportHand!=="string" || !Object.hasOwn(supportHands,o.supportHand))) ||
      (o.arrival !== undefined && (typeof o.arrival!=="string" || !Object.hasOwn(arrivals,o.arrival))) ||
      [o.supporterId,o.entrantId,o.entranceCue].some(v => v !== undefined && (typeof v !== "string" || v.length > 500)))
    throw Error("请核对扶页手、角色和入画依据");
  for (const [value, max] of [[o.length, 10], [o.angle, 150], [o.crossing, 100]] as const) {
    if (value !== null && (!Number.isFinite(value) || value < 0 || value > max)) throw Error("实测参数超出范围");
  }
  if (o.length === 0) throw Error("纸张全长须为正，未知时应留空");
  for (const [name, pt] of Object.entries(o.marks)) {
    if (!Object.hasOwn(markerNames, name) || !Array.isArray(pt) || pt.length !== 2 ||
      !pt.every(value => Number.isFinite(value) && value >= 0 && value <= 1)) throw Error("标记超出画面");
  }
  const {safeA, safeB} = o.marks;
  if ((safeA || safeB) && !(safeA && safeB && safeA[0] < safeB[0] && safeA[1] < safeB[1]))
    throw Error("请标完整保护矩形的左上、右下角");
}

// Map the projected page to a unit square. Reject folds, degenerate fits and points behind the plane.
export function pageMarks(o: Observation) {
  const {spineTop: a, edgeTop: b, edgeBottom: c, spineBottom: d, corner, finger} = o.marks;
  if (!a || !b || !c || !d || !corner || o.visibility !== "clear") return;
  const corners = [a, b, c, d];
  const turns = corners.map((p, i) => {
    const q = corners[(i + 1) % 4]!, r = corners[(i + 2) % 4]!;
    return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  });
  if (!turns.every(n => n > .0001) && !turns.every(n => n < -.0001)) return;
  const x1 = b[0] - c[0], x2 = d[0] - c[0], x3 = a[0] - b[0] + c[0] - d[0];
  const y1 = b[1] - c[1], y2 = d[1] - c[1], y3 = a[1] - b[1] + c[1] - d[1];
  const det = x1 * y2 - x2 * y1;
  if (Math.abs(det) < 1e-6) return;
  const g = (x3 * y2 - x2 * y3) / det, h = (x1 * y3 - x3 * y1) / det;
  function project([x,y]: Point): Point | undefined {
    const e = b![0] * (1+g) - a![0] - x*g, f = d![0] * (1+h) - a![0] - x*h;
    const k = b![1] * (1+g) - a![1] - y*g, l = d![1] * (1+h) - a![1] - y*h;
    const n = e*l - f*k, u = ((x-a![0])*l - (y-a![1])*f)/n, v = ((y-a![1])*e - (x-a![0])*k)/n;
    if (Math.abs(n) < 1e-6 || 1+g*u+h*v < .0001 || !Number.isFinite(u+v)) return;
    return [u,v];
  }
  const paper = project(corner), grip = finger && project(finger);
  if (!paper) return;
  const delta: Point | undefined = grip && [grip[0]-paper[0], grip[1]-paper[1]];
  return { paper, delta };
}

function pageCoordinates(o: Observation) {
  const p = pageMarks(o);
  return p?.delta && {paper:p.paper,delta:p.delta};
}

/** Evidence for the optional gap -> touch -> grip interval, never inferred from a pose. */
export function firstContactProblem(records: Observation[], firstFrame: number, anchor: string) {
  const seq = records.slice().sort((a,b) => a.frame-b.frame);
  const grip = seq.findIndex(o => o.phase === "grip");
  const first = seq[0];
  if (!first || first.frame !== firstFrame || first.phase !== "approach" || grip < 2)
    return "缺少入镜留缝、首次触纸或夹紧的实帧观察。";
  const lastGrip = seq.findLastIndex(o => o.phase === "grip");
  const start = seq.slice(0, lastGrip+1);
  if (seq.some(o => o.attempt !== first.attempt || o.anchor !== anchor || o.visibility !== "clear") ||
      seq.slice(grip,lastGrip+1).some(o => o.phase !== "grip") ||
      seq.slice(lastGrip+1).some(o => !["pull", "held"].includes(o.phase)))
    return "首次触纸到平抽须为同一纸角和同一次明确尝试。";
  const touch = start.findIndex(o => o.phase === "touch");
  if (touch <= 0 || start.slice(0,touch).some(o => o.phase !== "approach") ||
      start.slice(touch,grip).some(o => o.phase !== "touch"))
    return "应先留缝，再首次触纸、夹紧，不能提前平移或重新触纸。";
  const pos = start.map(pageCoordinates);
  const origin = pos[0];
  if (!origin || pos.some(x => !x)) return "请在留缝、触纸和夹紧帧标明书脊、压边、纸角及指腹。";
  if (pos.some(x => Math.hypot(x!.paper[0]-origin.paper[0],x!.paper[1]-origin.paper[1]) > .015))
    return "夹紧前纸角已有位移，请核对同一压页和纸角。";
  return "";
}

export function contactReport(records: Observation[], lastFrame: number) {
  const unknown = (reason: string) => ({ reason, displacement: null, drift: null, exposed: null });
  const last = records.find(o => o.frame === lastFrame);
  if (!last || last.phase !== "held" || !last.anchor.trim()) return unknown("裁后末帧尚未标明同页、停稳与夹持");
  const sorted = records.slice().sort((a,b) => a.frame-b.frame);
  const at = sorted.findLastIndex(o => o.frame <= lastFrame && o.phase === "grip" && o.attempt === last.attempt);
  if (at < 0) return unknown("本次尝试缺少夹紧实帧");
  const sequence = sorted.slice(at).filter(o => o.frame <= lastFrame);
  if (!sequence.some(o => o.phase === "pull") || sequence.some(o => o.anchor !== last.anchor ||
    o.attempt !== last.attempt || !["grip", "pull", "held"].includes(o.phase) || o.visibility !== "clear"))
    return unknown("同次夹持到平移的连续依据不足，遮挡、上掀或重新夹持须分开核对");
  const coords = sequence.map(pageCoordinates);
  if (coords.some(x => !x)) return unknown("请在夹持、平移、停稳各采样帧标明书脊与压边四角、纸角和夹持点");
  const start = coords[0]!, end = coords.at(-1)!;
  const displacement = end.paper[0]-start.paper[0];
  const drift = Math.max(...coords.map(x => Math.hypot(x!.delta[0]-start.delta[0], x!.delta[1]-start.delta[1])));
  const exposed = last.length ? (end.paper[0] - 1) / last.length : null;
  const reason = displacement <= .015 || coords.some((x,i) => i > 0 && x!.paper[0] < coords[i-1]!.paper[0] - .015)
    ? "未测到持续向外的纸边位移" : drift > .06 ? "指腹相对纸角明显滑移，需复核夹持"
    : exposed === null ? "未知纸张全长，不能认定半张" : Math.abs(exposed-.5) > .05 ? "估算露出量偏离半张" : "";
  return { displacement, drift, exposed, reason };
}

/** Compare human labels on the candidate clock. No interpolation through missing frames. */
export function pullTiming(records: readonly Observation[], cut: Pick<import("./cut-state").CutState,"at">,
  plan: Pick<import("./rehearsal").Rehearsal,"anchor"|"startSec"|"stopSec">) {
  const ordered = [...records].sort((a,b)=>a.frame-b.frame);
  const pulls = ordered.filter(o=>o.phase==="pull");
  const first = pulls[0];
  if (!first || !plan.anchor.trim()) return "证据不足，请先确认计划部位并记录平抽帧。";
  if (pulls.some(o=>o.attempt!==first.attempt)) return "存在多次平抽，不能合并比较。";
  const stop = ordered.find(o=>o.frame>first.frame && o.phase==="held" && o.attempt===first.attempt);
  if (!stop || pulls.some(o=>o.frame>stop.frame)) return "证据不足，需补停稳帧或分开多次动作。";
  const sample = cut.at(first.frame);
  const valid = (o:Observation) => {
    const at = cut.at(o.frame);
    return o.anchor===plan.anchor && o.attempt===first.attempt && o.visibility==="clear" &&
      at && !at.combined && !at.source.stale && at.source.sha256 && at.source.takeId &&
      at.source.clipId===sample?.source.clipId && at.relativeTick!==undefined && at.relativeTick>=0 &&
      at.source.retime?.kind!=="hold";
  };
  if (ordered.some(o=>o.frame>=first.frame && o.frame<=stop.frame &&
    (!valid(o) || (o!==stop && o.phase!=="pull"))))
    return "证据不足，需同一部位、同次夹持、同一清晰片段的连续动作。";
  function describe(o:Observation,prev:Observation["phase"],label:string,planned:number) {
    const before = ordered.find(r=>r.frame===o.frame-1);
    const tick = cut.at(o.frame)!.relativeTick!;
    const exact = before && before.phase===prev && valid(before) && cut.at(before.frame)!.relativeTick!<tick;
    const actual = ticksToSeconds(tick);
    const delta = actual-planned;
    return (exact ? label : "首次标记"+label+"（缺相邻前帧证据）")+" 第"+o.frame+"帧，候选 "+actual.toFixed(3)+
      " 秒，计划 "+planned.toFixed(3)+" 秒，差 "+(delta>0?"+":"")+delta.toFixed(3)+" 秒";
  }
  return describe(first,"grip","平抽启动",plan.startSec)+"。"+describe(stop,"pull","停稳",plan.stopSec)+"。";
}

