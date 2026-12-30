import { mapVideoFrame, requireTick, type RenderPlan, type VideoRenderSpan } from "../timeline";
import type {
  CameraKeyframe, PoseKeyframe, SceneSample, SceneStage, StageBinding,
  StageFrameSample, StageState, Vec3,
} from "./types";

function text(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label}无效。`);
}

function vector(value: Vec3, label: string, positive = false): void {
  if (!Array.isArray(value) || value.length !== 3 ||
      value.some((part) => !Number.isFinite(part) || (positive && part <= 0))) {
    throw new Error(`${label}无效。`);
  }
}

function ids<T extends { id: string }>(list: T[], label: string): void {
  if (!Array.isArray(list)) throw new Error(`${label}列表无效。`);
  const seen = new Set<string>();
  for (const entry of list) {
    text(entry?.id, label + " ID");
    if (seen.has(entry.id)) throw new Error(`${label} ID 重复。`);
    seen.add(entry.id);
  }
}

function validateKeys<T extends { tick: number }>(
  keys: T[], durationTick: number, validate: (key: T) => void,
): void {
  if (!Array.isArray(keys) || !keys.length || keys[0]?.tick !== 0) throw new Error("关键帧必须从场次原点开始。");
  let previous = -1;
  for (const key of keys) {
    requireTick(key.tick, "关键帧时间");
    if (key.tick <= previous || key.tick > durationTick) throw new Error("关键帧逆序、重复或超出场次。");
    validate(key);
    previous = key.tick;
  }
}

export function validateSceneStage(stage: SceneStage): void {
  text(stage?.sceneId, "舞台场次");
  requireTick(stage.durationTick, "场次表演时长");
  if (stage.durationTick === 0) throw new Error("场次表演时长不能为空。");
  ids(stage.objects, "舞台对象");
  ids(stage.cameras, "摄影机");
  ids(stage.landmarks, "地标");
  if (!stage.cameras.length) throw new Error("舞台至少需要一个摄影机。");
  const entities = new Set<string>();
  for (const object of stage.objects) {
    text(object.entityId, "对象关联资产身份");
    if (entities.has(object.entityId)) throw new Error("同一场次身份存在多个代理对象。");
    entities.add(object.entityId);
    if (!["box", "capsule", "sphere"].includes(object.shape)) throw new Error("代理几何类型无效。");
    vector(object.size, "代理尺寸", true);
    validateKeys(object.keyframes, stage.durationTick, (key: PoseKeyframe) => {
      vector(key.position, "代理位置");
      vector(key.rotation, "代理旋转");
    });
  }
  for (const camera of stage.cameras) {
    text(camera.name, "摄影机名称");
    if (!Number.isFinite(camera.fov) || camera.fov <= 0 || camera.fov >= 180) throw new Error("摄影机视角无效。");
    validateKeys(camera.keyframes, stage.durationTick, (key: CameraKeyframe) => {
      vector(key.position, "摄影机位置");
      vector(key.target, "摄影机目标");
      if (key.position.every((part, index) => part === key.target[index])) throw new Error("摄影机位置与目标重合。");
    });
    // Relative position-to-target is a line segment. Its closest point
    // to zero may occur between two valid keys. Normalize by the actual
    // coordinate scale before arithmetic and account only for float roundoff;
    // two decimal inputs can coincide at a sampled frame even when their
    // computed real-valued root rounds to a slightly different fraction.
    if(stage.planning)for(let i=1;i<camera.keyframes.length;i++){
      const a=camera.keyframes[i-1]!,b=camera.keyframes[i]!;
      const scale=Math.max(...[...a.position,...a.target,...b.position,...b.target].map(Math.abs));
      const from=a.position.map((p,j)=>p/scale-a.target[j]!/scale);
      const to=b.position.map((p,j)=>p/scale-b.target[j]!/scale);
      const delta=to.map((p,j)=>p-from[j]!);
      const length2=delta.reduce((n,d)=>n+d*d,0);
      const f=length2===0?0:Math.max(0,Math.min(1,-delta.reduce((n,d,j)=>n+d*from[j]!,0)/length2));
      if(Math.hypot(...from.map((p,j)=>p+f*delta[j]!))<=16*Number.EPSILON)
        throw Error("机位运动中与注视点重合，请调整中间路径");
    }
  }
  for (const landmark of stage.landmarks) {
    text(landmark.name, "地标名称");
    vector(landmark.position, "地标位置");
    vector(landmark.size, "地标尺寸", true);
  }
  if(stage.planning!==undefined){
    text(stage.planning.proposalId,"调度计划");
    text(stage.planning.basis,"调度依据");
    if(!Array.isArray(stage.planning.shots)||!stage.planning.shots.length)throw Error("调度计划没有镜头");
    const shots=new Set<string>();
    let cursor=0;
    for(const shot of stage.planning.shots){
      text(shot.shotId,"调度镜头");text(shot.cameraId,"调度机位");
      requireTick(shot.performanceInTick,"调度入点");requireTick(shot.performanceOutTick,"调度出点");
      if(shots.has(shot.shotId)||shot.performanceInTick!==cursor||shot.performanceOutTick<=cursor||
         !stage.cameras.some(c=>c.id===shot.cameraId))throw Error("场次调度镜头范围或机位无效");
      shots.add(shot.shotId);cursor=shot.performanceOutTick;
    }
    if(cursor!==stage.durationTick)throw Error("场次调度时长与镜头不符");
  }
}

function interpolate(a: Vec3, b: Vec3, factor: number): Vec3 {
  return [a[0] * (1 - factor) + b[0] * factor, a[1] * (1 - factor) + b[1] * factor, a[2] * (1 - factor) + b[2] * factor];
}

function pair<T extends { tick: number }>(keys: T[], tick: number): [T, T, number] {
  let low = 0;
  let high = keys.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (keys[mid]!.tick <= tick) low = mid;
    else high = mid - 1;
  }
  const a = keys[low]!;
  const b = keys[low + 1] ?? a;
  return [a, b, a === b ? 0 : (tick - a.tick) / (b.tick - a.tick)];
}

/** Evaluate authored positions for the requested instant; no mutable animation clock. */
export function sampleScene(stage: SceneStage, performanceTick: number, cameraId: string): SceneSample {
  requireTick(performanceTick, "场次表演时间");
  if (performanceTick > stage.durationTick) throw new Error("场次表演时间超出范围。");
  const camera = stage.cameras.find((entry) => entry.id === cameraId);
  if (!camera) throw new Error("摄影机不存在。");
  const [cameraA, cameraB, cameraFactor] = pair(camera.keyframes, performanceTick);
  const position = interpolate(cameraA.position, cameraB.position, cameraFactor);
  const target = interpolate(cameraA.target, cameraB.target, cameraFactor);
  if (position.every((part, index) => part === target[index])) throw new Error("当前摄影机位置与目标重合。");
  return {
    sceneId: stage.sceneId, performanceTick,
    objects: stage.objects.map(({ keyframes, ...object }) => {
      const [a, b, factor] = pair(keyframes, performanceTick);
      return { ...object, size: [...object.size], position: interpolate(a.position, b.position, factor), rotation: interpolate(a.rotation, b.rotation, factor) };
    }),
    camera: { id: camera.id, name: camera.name, fov: camera.fov, position, target },
    landmarks: stage.landmarks.map((entry) => ({ ...entry, position: [...entry.position], size: [...entry.size] })),
  };
}

export function validateStageBinding(binding: StageBinding, world: SceneStage): void {
  for (const [id, label] of [
    [binding?.clipId, "片段"], [binding?.assetId, "素材"], [binding?.shotId, "镜头"],
    [binding?.sceneId, "场次"], [binding?.cameraId, "摄影机"],
  ]) text(id, label + " ID");
  if(binding.takeId!==undefined)text(binding.takeId,"舞台关联候选");
  for (const tick of [binding.sourceInTick, binding.sourceOutTick, binding.performanceInTick, binding.performanceOutTick]) {
    requireTick(tick, "舞台关联时间");
  }
  if (binding.sourceOutTick <= binding.sourceInTick || binding.performanceOutTick <= binding.performanceInTick ||
      binding.performanceOutTick > world.durationTick || binding.sceneId !== world.sceneId ||
      !world.cameras.some((camera) => camera.id === binding.cameraId)) {
    throw new Error("舞台关联范围、场次或摄影机无效。");
  }
}

/** Integer/rational source-to-performance mapping: no floating seconds accumulated across cuts. */
export function performanceTickForSource(binding: StageBinding, sourceTick: number): number | null {
  requireTick(sourceTick, "镜头素材时间");
  if (sourceTick < binding.sourceInTick || sourceTick >= binding.sourceOutTick) return null;
  const offset = BigInt(sourceTick - binding.sourceInTick) * BigInt(binding.performanceOutTick - binding.performanceInTick);
  return binding.performanceInTick + Number(offset / BigInt(binding.sourceOutTick - binding.sourceInTick));
}

function sameMapping(a: StageBinding, b: StageBinding): boolean {
  return a.shotId === b.shotId && a.takeId===b.takeId && a.sceneId === b.sceneId && a.cameraId === b.cameraId &&
    a.sourceInTick === b.sourceInTick && a.sourceOutTick === b.sourceOutTick &&
    a.performanceInTick === b.performanceInTick && a.performanceOutTick === b.performanceOutTick;
}

/**
 * Use the compiler's exact current source tick. An explicitly identified split can inherit a unique
 * source mapping; an unknown or ambiguous mapping is unavailable, not falsely synchronized.
 */
function sampleMappedStage(state: StageState, span: VideoRenderSpan, sourceTick: number, timelineTick: number, frame: number): StageFrameSample | null {
  // Optional explicit stable shot identity is carried by newer timeline edit operations.
  const shotId = (span as typeof span & { shotId?: string }).shotId;
  let binding = state.bindings.find((item) => item.clipId === span.clipId);
  if (binding && (binding.assetId !== span.assetId || (binding.takeId!==undefined&&binding.takeId!==span.takeId) || (shotId !== undefined && binding.shotId !== shotId))) return null;
  if (!binding && shotId !== undefined) {
    const matching = state.bindings.filter((item) => item.shotId === shotId && item.assetId === span.assetId &&
      (item.takeId===undefined||item.takeId===span.takeId) && performanceTickForSource(item, sourceTick) !== null);
    binding = matching[0];
    if (binding && matching.some((entry) => !sameMapping(binding!, entry))) return null;
  }
  if (!binding) return null;
  const performanceTick = performanceTickForSource(binding, sourceTick);
  const world = state.worlds.find((item) => item.sceneId === binding!.sceneId);
  if (performanceTick === null || !world) return null;
  return { ...sampleScene(world, performanceTick, binding.cameraId), clipId: span.clipId,
    assetId: span.assetId, shotId: binding.shotId, sourceTick, timelineTick, frame };
}


export interface StageContributorSample {
  clipId: string; assetId: string; sourceTick: number;
  weightNumerator: number; weightDenominator: number; handle: boolean;
  sample: StageFrameSample | null;
}

/** Explicit authored view(s), not a rendered composite. Handle outside the authored
 * performance binding is unavailable, even when an actual video source exists.
 */
export function sampleStageContributors(state: StageState, plan: RenderPlan, frame: number): StageContributorSample[] {
  const mapping = mapVideoFrame(plan, frame);
  if (!mapping) return [];
  return mapping.contributors.map(({ span, sourceTick, weightNumerator, weightDenominator, handle }) => ({
    clipId: span.clipId, assetId: span.assetId, sourceTick, weightNumerator, weightDenominator, handle,
    sample: sampleMappedStage(state, span, sourceTick, mapping.timelineTick, frame),
  }));
}

/** Do not label a single stage pose as the picture within a declared dissolve window.
 * View each contributor separately, including explicit unavailable handle samples.
 */
export function sampleStageFrame(state: StageState, plan: RenderPlan, frame: number): StageFrameSample | null {
  const mapping = mapVideoFrame(plan, frame);
  if (!mapping || mapping.contributors.length !== 1) return null;
  return sampleMappedStage(state, mapping.span, mapping.sourceTick, mapping.timelineTick, frame);
}
