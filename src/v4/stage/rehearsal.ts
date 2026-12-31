import { TICKS_PER_SECOND } from "../timeline";
import type { SceneSample, Vec3 } from "./types";

export const actions = {
  door: "开门与跨槛", turn: "翻页露角", touch: "靠近并触纸", pull: "夹紧后平抽",
  release: "同页松手", ticket: "滑票与转正", still: "接续停留",
};
export const relations = {
  auto: "沿用分镜", match: "同机顺接", reverse: "反打重投影", insert: "插入特写",
  resume: "回到指定镜头", jump: "有意跳时", cross: "换场重建",
};
export const angles = { front: "正面", back: "反面", overhead: "俯拍", close: "局部近景" };
export type Action = keyof typeof actions;
export interface Rehearsal {
  action: Action;
  relation: keyof typeof relations;
  camera: keyof typeof angles;
  fov: number;
  anchor: string;
  fromShot: string;
  exception: string;
  hand: "left" | "right";
  edge: "left" | "right";
  // Axis is in the local set, never inferred from the screen.
  hinge: "left" | "right";
  angleIn: number;
  angleOut: number;
  crossingIn: number;
  crossingOut: number;
  ring: "none" | "hit" | "tail";
  startSec: number;
  stopSec: number;
  distanceCm: number;
  sourceMotion: "unknown" | "still" | "moving";
  executor: "keep" | "model" | "post";
  permitStack: boolean;
}

export function initialRehearsal(action: Action, seconds: number, frameSeconds = 1/24): Rehearsal {
  const end = action === "touch" ? Math.max(seconds - frameSeconds, seconds * .5) : seconds * .8;
  return {
    action, camera: action === "door" ? "front" : "overhead", fov: action === "door" ? 44 : 42,
    anchor: "", hand: "right", edge: "left", hinge: "left", fromShot: "", exception: "",
    angleIn: 0, angleOut: 48, crossingIn: 0, crossingOut: 50, ring: "none", relation: "auto",
    startSec: Number((seconds * (action === "pull" ? .656 : .15)).toFixed(4)),
    stopSec: Math.floor(end * 10000) / 10000, distanceCm: 4.6,
    sourceMotion: "unknown", executor: "keep", permitStack: false,
  };
}
export function validateRehearsal(p: Rehearsal, durationTick: number) {
  if (!p || !Object.hasOwn(actions, p.action) || !Object.hasOwn(angles, p.camera) || !Object.hasOwn(relations, p.relation) ||
      ![p.hand, p.edge, p.hinge].every(x => x === "left" || x === "right") ||
      !["none", "hit", "tail"].includes(p.ring) || !["unknown", "still", "moving"].includes(p.sourceMotion) ||
      !["keep", "model", "post"].includes(p.executor) || typeof p.permitStack !== "boolean" ||
      ![p.anchor, p.fromShot, p.exception].every(x => typeof x === "string" && x.length <= 300)) throw Error("局部调度参数无效");
  const within = (n: number, max: number) => Number.isFinite(n) && n >= 0 && n <= max;
  if (!within(p.startSec, p.stopSec) || !within(p.stopSec, durationTick / TICKS_PER_SECOND) ||
      p.stopSec <= p.startSec) throw Error("动作起止须在本镜时长内，结束晚于开始");
  if (!within(p.fov, 110) || p.fov < 12 || !within(p.distanceCm, 10.6) || p.distanceCm === 0 ||
      ![p.angleIn, p.angleOut].every(n => within(n, 150)) ||
      ![p.crossingIn, p.crossingOut].every(n => within(n, 100))) throw Error("请核对视角、开度、跨槛进度和抽出距离");
  if ((p.relation === "resume" && !p.fromShot) || ((p.relation === "jump" || p.relation === "resume") && !p.exception.trim()))
    throw Error("跳时与插镜回接需填写依据，回接还须选择返回点");
  if (p.permitStack && (p.sourceMotion !== "moving" || p.executor === "keep")) throw Error("只能为已有运动批准一次明确的叠加");
}

const clamp = (n: number) => Math.max(0, Math.min(1, n));
const lerp = (a: number, b: number, f: number) => a + (b - a) * f;
/** Fixed-world centimetres. Only proxy state follows the authored clock. No inference about a take. */
export function rehearsalState(p: Rehearsal, tick: number, durationTick: number) {
  const t = tick / TICKS_PER_SECOND;
  const f = clamp((t - p.startSec) / (p.stopSec - p.startSec));
  const atEnd = tick >= durationTick;
  const touch = p.action === "touch" ? (atEnd ? 1 : clamp((t - p.startSec) / Math.max(.0001, p.stopSec - p.startSec))) : 1;
  const grip = p.action === "pull" ? clamp((t / Math.max(p.startSec, .001) - .45) / .55) : p.action === "release" ? 1 - f : 0;
  const distance = (p.action === "pull" ? f : p.action === "release" ? 1 : 0) * p.distanceCm;
  return {
    phase: p.action === "pull" ? (tick >= p.stopSec * TICKS_PER_SECOND ? "停稳" : t >= p.startSec ? "平抽" : "托入夹紧")
      : p.action === "touch" ? touch >= 1 ? "刚贴纸角" : "靠近"
      : p.action === "release" ? grip ? "松手中" : "已松手"
      : p.action === "ticket" ? f < .6 ? "滑票" : f < 1 ? "转正" : "并置"
      : actions[p.action],
    f, grip, touch, distance, exposed: 1.4 + distance,
    angle: lerp(p.angleIn, p.angleOut, f),
    crossing: lerp(p.crossingIn, p.crossingOut, f),
  };
}

type ProxyPart = SceneSample["objects"][number];
export function localRehearsal(sceneId: string, p: Rehearsal, tick: number, durationTick: number): SceneSample {
  const state = rehearsalState(p, tick, durationTick);
  const objects: ProxyPart[] = [];
  const add = (id: string, size: Vec3, position: Vec3, rotation: Vec3 = [0, 0, 0], color = "#dbba76",
               shape: ProxyPart["shape"] = "box") => {
    objects.push({ id, entityId: "proxy:" + id, size, position, rotation, shape, color });
  };
  const door = p.action === "door";
  let target: Vec3 = door ? [0, 1.15, 0] : [0, .75, 0];
  if (door) {
    const sign = p.hinge === "left" ? 1 : -1;
    const yaw = sign * state.angle * Math.PI / 180;
    const pivot = -.6 * sign;
    const leaf = (offset: number, y: number): Vec3 =>
      [pivot + sign * offset * Math.cos(yaw), y, -sign * offset * Math.sin(yaw)];
    add("门轴", [.055, 2.4, .055], [pivot, 1.2, 0], [0, 0, 0], "#efb450");
    add("对框", [.055, 2.4, .055], [-pivot, 1.2, 0], [0, 0, 0], "#52697d");
    add("门楣", [1.25, .05, .05], [0, 2.4, 0]);
    add("门槛", [1.25, .02, .14], [0, .01, 0]);
    add("门扇", [1.15, 2.3, .035], leaf(.6, 1.2), [0, yaw, 0], "#467b87");
    add("把手", [.04, .28, .13], leaf(1.04, 1.16), [0, yaw, 0], "#eac66f");
    add("铃", [.095, .11, .095], leaf(1, 2.18), [0, yaw, 0], "#fac03d", "sphere");
    add("跨槛", [.36, 1.68, .36], [.28 * sign, .84, 1.16 - state.crossing * .0232], [0, 0, 0], "#953c4d", "capsule");
  } else if (p.action === "ticket") {
    const x = -.2 + .133 * clamp(state.f / .6);
    const yaw = -.44 * (1 - clamp((state.f - .6) / .4));
    add("手记", [.16, .008, .2], [.07, .75, 0], [0, 0, 0], "#ddc79f");
    add("票", [.106, .002, .061], [x, .758, 0], [0, yaw, 0], "#72b6c2");
    add("车次区", [.07, .001, .014], [x, .76, 0], [0, yaw, 0], "#303a50");
    add("手记车次区", [.08, .001, .014], [.07, .755, 0], [0, 0, 0], "#303a50");
    add("落笔区", [.05, .001, .014], [.07, .755, .032], [0, 0, 0], "#793442");
    add("指腹", [.019, .015, .026], [x - .042, .77, .022], [0, 0, 0], "#df9d77", "sphere");
  } else if (p.action !== "still") {
    const side = p.edge === "left" ? -1 : 1;
    const outer = side * .136;
    const corner = outer + side * state.exposed / 100;
    const gripX = corner - side * .007;
    add("书封", [.28, .018, .2], [0, .735, 0], [0, 0, 0], "#18513f");
    add("内衬", [.272, .006, .194], [0, .747, 0], [0, 0, 0], "#e3cfa1");
    add("信纸", [.12, .001, .072], [corner - side * .06, .751, 0], [0, 0, 0], "#fffdf0");
    for (const d of [-1, 1]) add(d === -1 ? "左页" : "右页", [.134, .002, .192], [d * .069, .753, 0], [0, 0, 0], "#e0c78e");
    add("书脊", [.003, .004, .192], [0, .753, 0], [0, 0, 0], "#574533");
    if (p.action === "turn") {
      const roll = -side * Math.PI * state.f;
      add("翻动页", [.151, .001, .192], [side * .0755 * Math.cos(roll), .756 + .0755 * Math.sin(Math.PI * state.f), 0],
        [0, 0, -roll], "#f7ebcf");
    }
    add("扶脊手", [.024, .021, .043], [0, .764, -.061], [0, 0, 0], "#965240", "sphere");
    if (p.action !== "turn") {
      const approach = p.action === "touch" ? 1 - state.touch : p.action === "release" ? state.f : 0;
      const x = gripX + side * approach * .038;
      add("食指", [.012, .012, .033], [x, .7575 + approach * .033, .022], [.08, 0, 0], "#d79163", "sphere");
      add("拇指", [.012, .012, .029], [x + side * (1 - state.grip) * .018, .7445 - (1 - state.grip) * .012, .022],
        [0, 0, 0], "#c77f58", "sphere");
      add("袖口", [.06, .04, .085], [x + side * .014, .78 + approach * .036, .094], [0, 0, 0], "#80324a");
    }
    target = [side * (p.camera === "close" ? .13 : .04), .755, 0];
  }
  const offset: Vec3 = door
    ? (p.camera === "back" ? [-1.3, .3, -3.9] : p.camera === "overhead" ? [.04, 4.4, .4] :
      p.camera === "close" ? [.28, .05, 1.8] : [1.3, .3, 3.9])
    : (p.camera === "back" ? [-.08, .34, -.29] : p.camera === "overhead" ? [0, .45, .1] :
      p.camera === "close" ? [.02, .22, .08] : [.08, .34, .29]);
  return { sceneId, performanceTick: tick, objects, landmarks: [],
    camera: { id: p.camera, name: angles[p.camera], target, fov: p.fov,
      position: [target[0]+offset[0], target[1]+offset[1], target[2]+offset[2]] } };
}
