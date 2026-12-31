import { applyStudioChange, validateStudio } from "../stage/studio";
import { validateSceneStage, validateStageBinding } from "../stage";
import { assertCurrentStagePlan, plannedStageBinding, stagePlanningContext } from "../stage/planning";
import type { TimelineDocument } from "../timeline";
import type { StageBinding, StageCommand, StageState } from "../stage/types";
import { canonicalJson, detached } from "./json";
import type { ProjectContent } from "./types";

export function initialStage(): StageState { return { worlds: [], bindings: [] }; }

export function validateStageState<T>(content: ProjectContent<T>): void {
  const state = content.stage;
  if (!state || !Array.isArray(state.worlds) || !Array.isArray(state.bindings)) throw new Error("舞台状态无效。");
  validateStudio(state.studio);
  const scenes = new Set<string>();
  const outlines = [...content.film.previousOutlines, ...(content.film.outline ? [content.film.outline] : [])];
  for (const world of state.worlds) {
    validateSceneStage(world);
    if (scenes.has(world.sceneId) || !content.scenes.some((scene) => scene.id === world.sceneId)) {
      throw new Error("舞台场次不存在或重复。");
    }
    scenes.add(world.sceneId);
    if(world.planning){
      const proposal=content.film.proposals.find(p=>p.id===world.planning!.proposalId);
      const shots=proposal?.shots.filter(s=>s.sceneId===world.sceneId)??[];
      if(shots.length!==world.planning.shots.length||shots.some((shot,i)=>{
       const bound=world.planning!.shots[i]!;
       return shot.id!==bound.shotId||shot.durationTick!==bound.performanceOutTick-bound.performanceInTick;
      }))throw Error("历史场次调度的原计划镜头或时长无效");
    }
    // Historical identity remains addressable after a new script/outline. Scene identity is not a name.
    for (const object of world.objects) {
      if (!outlines.some((outline) => outline.scenes.some((scene) => scene.id === world.sceneId) &&
        outline.entities.some((entity) => entity.id === object.entityId))) {
        throw new Error("代理对象关联的场次资产身份不存在。");
      }
    }
  }
  const clips = new Set<string>();
  for (const binding of state.bindings) {
    const world = state.worlds.find((item) => item.sceneId === binding.sceneId);
    if (!world || clips.has(binding.clipId)) throw new Error("关联舞台不存在或片段关联重复。");
    validateStageBinding(binding, world);
    clips.add(binding.clipId);
    const asset = content.assets.find((item) => item.id === binding.assetId);
    if (!asset || asset.kind !== "video" || asset.durationTick === undefined || binding.sourceOutTick > asset.durationTick ||
        !content.shots.some((shot) => shot.id === binding.shotId && shot.sceneId === binding.sceneId)) {
      throw new Error("舞台关联的原镜头、场次或视频素材范围无效。");
    }
    if(binding.takeId!==undefined){
      const take=content.production.takes.find(t=>t.id===binding.takeId);
      if(!take||take.shotId!==binding.shotId||take.assetId!==binding.assetId||binding.sourceInTick<take.sourceInTick||binding.sourceOutTick>take.sourceOutTick)
        throw Error("舞台关联的原采用候选或源范围无效");
    }
  }
}

function upsertBinding(state: StageState, binding: StageBinding): void {
  const index = state.bindings.findIndex((item) => item.clipId === binding.clipId);
  if (index < 0) state.bindings.push(detached(binding));
  else state.bindings[index] = detached(binding);
}

export function applyStageCommand<T>(content: ProjectContent<T>, command: StageCommand): boolean {
  const state = content.stage;
  const before = canonicalJson(state);
  const input=content as unknown as ProjectContent<TimelineDocument>;
  if (command.type === "editStudio") {
    applyStudioChange(content, command.change);
  } else if (command.type === "setSceneStage") {
    const world = command.stage;
    validateSceneStage(world);
    const index = state.worlds.findIndex((item) => item.sceneId === world.sceneId);
    const old=state.worlds[index];
    if(world.planning){
      assertCurrentStagePlan(world,stagePlanningContext(input,world.sceneId));
      if(!old?.planning||canonicalJson(old.planning)!==canonicalJson(world.planning)){
        if(command.planReviewed!==true)throw Error("场次调度草案必须明确确认后保存");
        if(state.bindings.some(b=>b.sceneId===world.sceneId))throw Error("此场次已有实际视频关联，不能用新草案覆盖已批准调度");
      }
    }else if(old?.planning)throw Error("不能移除已批准场次调度的计划依据");
    if (index >= 0) {
      const previous = state.worlds[index]!;
      for (const object of world.objects) {
        const existing = previous.objects.find((item) => item.id === object.id);
        if (existing && existing.entityId !== object.entityId) throw new Error("代理对象 ID 不能改绑其他身份。");
      }
      state.worlds[index] = detached(world);
    } else state.worlds.push(detached(world));
    const supplied = new Set<string>();
    for (const binding of command.bindings ?? []) {
      if (binding.sceneId !== world.sceneId || supplied.has(binding.clipId)) throw new Error("批量舞台关联场次错配或重复。");
      supplied.add(binding.clipId);
      if(world.planning&&canonicalJson(plannedStageBinding(input,world,binding.clipId))!==canonicalJson(binding))
        throw Error("当前实际视频与批准场次调度关联不一致");
      upsertBinding(state, binding);
    }
  } else {
    const world=state.worlds.find(w=>w.sceneId===command.binding.sceneId);
    if(world?.planning&&canonicalJson(plannedStageBinding(input,world,command.binding.clipId))!==canonicalJson(command.binding))
      throw Error("当前实际视频与批准场次调度关联不一致");
    upsertBinding(state, command.binding);
  }
  return canonicalJson(state) !== before;
}
