import type {Snapshot} from "./contracts";
import {frameToTick} from "../timeline";
import {currentDirectorProposal} from "../film";

export interface ShotGroupRow {shotId:string;startFrame:number;endFrame:number}
export function groupShotOptions(snapshot:Snapshot){
  return (currentDirectorProposal(snapshot.film)?.shots??[]).filter(shot=>
    snapshot.scenes.some(scene=>scene.id===shot.sceneId&&scene.episodeId===snapshot.production.activeEpisodeId));
}
/** Bounds are on the project's exact tick grid, not assumed source frame numbers. */
export function validateShotGroup(snapshot:Snapshot,assetId:string,rows:readonly ShotGroupRow[]){
  const asset=snapshot.assets.find(item=>item.id===assetId&&item.kind==="video"&&item.durationTick!==undefined);
  if(!asset||!asset.durationTick)throw new Error("请选择已导入并实测时长的视频。");
  if(rows.length<2)throw new Error("至少选择两个当前分集镜头。");
  const shots=groupShotOptions(snapshot),frameTick=frameToTick(1,snapshot.timeline.frameRate);
  const maxFrame=Math.floor(asset.durationTick/frameTick);
  let previousShot=-1,previousEnd=0;
  for(const row of rows){
    const index=shots.findIndex(shot=>shot.id===row.shotId);
    if(index<=previousShot)throw new Error("镜头必须按当前导演顺序且不重复。");
    if(!Number.isSafeInteger(row.startFrame)||!Number.isSafeInteger(row.endFrame)||row.startFrame<previousEnd||row.endFrame<=row.startFrame||row.endFrame>maxFrame)throw new Error("请填写合法、不重叠、按顺序且不超出原片实测时长的切点。");
    previousShot=index;previousEnd=row.endFrame;
  }
  return {asset,frameTick,rows:rows.map(row=>({shotId:row.shotId,sourceInTick:row.startFrame*frameTick,sourceOutTick:row.endFrame*frameTick}))};
}
