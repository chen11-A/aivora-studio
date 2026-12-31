// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {TakePanel} from "./TakePanel";
import type {RevisionEdit,Snapshot} from "../app/contracts";

it("a guided candidate with a current subtitle offers one explicit reanchor confirmation; cancelling sends no edit",async()=>{
 const shot={id:"shot",durationTick:960000,referenceEntityIds:[]},outline={id:"o",scriptRevision:"r"};
 const base={shotId:"shot",proposalId:"p",scriptRevision:"r",outlineId:"o",referenceCandidateIds:[],sourceInTick:0,sourceOutTick:960000};
 const old={...base,id:"old",assetId:"old-picture"},next={...base,id:"new",assetId:"new-picture",stageGuide:{range:{startFrame:0,endFrame:96},options:{width:640,height:360,revision:"review"},basisSha256:"a".repeat(64)}};
 const snapshot={project:{id:"fixture"},revision:4,assets:[{id:"old-picture",kind:"video",name:"old"},{id:"new-picture",kind:"video",name:"new"}],
  film:{scriptRevision:"r",outline,proposals:[{id:"p",outlineId:"o",scriptRevision:"r",shots:[shot]}],adoptedProposalId:"p",candidates:[],adoptions:[]},
  production:{activeEpisodeId:"e",takes:[old,next],takeSelections:[{shotId:"shot",takeId:"old",locked:false}],
   subtitleDocuments:[{episodeId:"e",document:{version:1,language:"zh",lines:[{id:"l",originClipId:"occurrence",videoAssetId:"old-picture",takeId:"old",shotId:"shot"}]}}]},
  timeline:{audioMode:"tracks",tracks:[{id:"v",kind:"video",clips:[{id:"occurrence",shotId:"shot",assetId:"old-picture",takeId:"old"}]}]}} as unknown as Snapshot;
 const edit=vi.fn<(command:RevisionEdit,description:string)=>void>(),confirm=vi.spyOn(window,"confirm");
 const container=document.createElement("div");document.body.append(container);const root=createRoot(container);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 try{
  await React.act(async()=>root.render(React.createElement(TakePanel,{snapshot,shotId:"shot",busy:false,edit,onProject:()=>{}})));
  const button=Array.from(container.querySelectorAll("button")).find(b=>b.textContent==="采用并重新定位字幕")!;
  expect(button).toBeDefined();expect(button.disabled).toBe(false);
  confirm.mockReturnValueOnce(false);await React.act(async()=>button.click());expect(edit).not.toHaveBeenCalled();
  confirm.mockReturnValueOnce(true);await React.act(async()=>button.click());
  expect(edit).toHaveBeenCalledExactlyOnceWith({type:"adoptShotTake",takeId:"new",subtitleReanchorReviewed:true},"采用候选并重新定位字幕");
 }finally{await React.act(async()=>root.unmount());container.remove();confirm.mockRestore();vi.unstubAllGlobals();}
});
