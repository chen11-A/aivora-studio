import {describe,expect,it} from "vitest";
import type {Snapshot} from "./contracts";
import {validateShotGroup,groupShotOptions} from "./shot-group";

const a={shotId:"a",startFrame:0,endFrame:30},b={shotId:"b",startFrame:30,endFrame:60};
const snapshot={production:{activeEpisodeId:"e"},film:{scriptRevision:"r",outline:{id:"o",scriptRevision:"r"},adoptedProposalId:"p",proposals:[{id:"p",scriptRevision:"r",outlineId:"o",shots:[{id:"a",sceneId:"s"},{id:"b",sceneId:"s"},{id:"other",sceneId:"s2"}]}]},scenes:[{id:"s",episodeId:"e"},{id:"s2",episodeId:"e2"}],timeline:{frameRate:{num:30,den:1}},assets:[{id:"video",kind:"video",durationTick:480001,sha256:"a".repeat(64)}]} as unknown as Snapshot;

describe("manual shot group mapping",()=>{
 it("converts reviewed integer project frames into exact original source ranges and keeps order",()=>{
  expect(groupShotOptions(snapshot).map(shot=>shot.id)).toEqual(["a","b"]);
  expect(validateShotGroup(snapshot,"video",[a,b]).rows).toEqual([{shotId:"a",sourceInTick:0,sourceOutTick:240000},{shotId:"b",sourceInTick:240000,sourceOutTick:480000}]);
 });
 it("rejects unknown assets, reversed/duplicate/cross-episode shots, overlap, noninteger, and incomplete frame beyond measured duration",()=>{
  expect(()=>validateShotGroup(snapshot,"missing",[a,b])).toThrow();
  for(const rows of [[a],[b,a],[a,{...b,shotId:"a"}],[a,{...b,shotId:"other"}],[a,{...b,startFrame:29}],[a,{...b,endFrame:61}],[a,{...b,endFrame:59.5}],[a,{...b,startFrame:NaN}]])expect(()=>validateShotGroup(snapshot,"video",rows)).toThrow();
 });
});
