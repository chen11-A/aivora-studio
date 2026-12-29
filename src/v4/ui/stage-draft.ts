import type { SceneStage, StageBinding } from "../stage";
import type { Snapshot } from "../app/contracts";
import { currentOutline } from "../film";
import { TICKS_PER_SECOND } from "../timeline";

export function initialStage(snapshot: Snapshot, sceneId: string, makeId: () => string): { stage: SceneStage; bindings: StageBinding[] } {
  const clips = snapshot.timeline.tracks.find(track => track.kind === "video")?.clips ?? [];
  const cameraId = makeId();
  let durationTick = 0;
  const bindings: StageBinding[] = [];
  const used = new Set<string>();
  for (const clip of clips) {
    const shotId = clip.shotId ?? clip.id;
    if (snapshot.shots.find(shot => shot.id === shotId)?.sceneId !== sceneId) continue;
    const key = JSON.stringify([shotId, clip.assetId]);
    if (used.has(key)) continue;
    used.add(key);
    const sourceOutTick = snapshot.assets.find(asset => asset.id === clip.assetId)?.durationTick ?? clip.sourceOutTick;
    bindings.push({ clipId: clip.id, assetId: clip.assetId, shotId, sceneId, cameraId,
      sourceInTick: 0, sourceOutTick, performanceInTick: durationTick, performanceOutTick: durationTick + sourceOutTick });
    durationTick += sourceOutTick;
  }
  durationTick = Math.max(durationTick, TICKS_PER_SECOND);
  const outline = snapshot.film.outline?.scriptRevision === snapshot.film.scriptRevision ? currentOutline(snapshot.film) : undefined;
  const refs = new Set(outline?.beats.filter(beat => beat.sceneId === sceneId).flatMap(beat => [...(beat.characterIds ?? []), ...(beat.props ?? []), ...(beat.speakerId ? [beat.speakerId] : [])]));
  const entities = outline?.entities.filter(entity => refs.has(entity.id)) ?? [];
  const stage: SceneStage = {
    sceneId, durationTick,
    objects: entities.map((entity,index) => ({
      id: makeId(), entityId: entity.id, shape: entity.kind === "character" ? "capsule" : "box",
      size: entity.kind === "character" ? [.6,1.8,.6] : [.35,.35,.35],
      keyframes: [{tick:0,position:[index*1.2-1,entity.kind === "character" ? .9 : .2,0],rotation:[0,0,0]}],
    })),
    cameras: [{id:cameraId,name:"场次主机位",fov:48,keyframes:[{tick:0,position:[5,3.4,7],target:[0,1,0]}]}],
    landmarks:[{id:makeId(),name:"后方地标",position:[0,1,-3],size:[3,2,.25]}],
  };
  return {stage,bindings};
}
