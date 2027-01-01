// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {PortableDelivery} from "./PortableDelivery";
import {compileTimeline} from "../timeline";
import type {Snapshot,DesktopRequest,DesktopResponse} from "../app/contracts";
import {languagePictureBasis} from "../production/language-picture";
const T=240000;
it("only selected language receives the explicitly reviewed local candidate; cancellation and project switch discard selection",async()=>{
 const shot={id:"shot",title:"对白",sceneId:"s",referenceEntityIds:[],lines:[{beatId:"b",speakerId:"actor",text:"走吧。"}]};
 const common={shotId:"shot",proposalId:"p",scriptRevision:"r",outlineId:"o",referenceCandidateIds:[],sourceInTick:0,sourceOutTick:T};
 const prior={...common,id:"old",assetId:"old-asset"},candidate={...common,id:"new",assetId:"new-asset"};
 const clip={id:"clip",shotId:"shot",takeId:"old",assetId:"old-asset",sourceInTick:0,sourceOutTick:T,timelineStartTick:0,audio:{participation:"mute" as const}};
 const assets=[{id:"old-asset",kind:"video",name:"old",durationTick:T,sha256:"a".repeat(64)},{id:"new-asset",kind:"video",name:"new",durationTick:T,sha256:"b".repeat(64)},
  {id:"zh",kind:"audio",name:"zh.wav",durationTick:T/2,sha256:"c".repeat(64)},{id:"en",kind:"audio",name:"en.wav",durationTick:T/2,sha256:"d".repeat(64)}];
 const snapshot={project:{id:"fixture"},revision:4,shots:[shot],scenes:[{id:"s",episodeId:"e"}],assets,
  film:{scriptRevision:"r",outline:{id:"o",scriptRevision:"r"},proposals:[{id:"p",outlineId:"o",scriptRevision:"r",shots:[shot]}],adoptedProposalId:"p",candidates:[],adoptions:[]},
  production:{activeEpisodeId:"e",takes:[prior,candidate],takeSelections:[{shotId:"shot",takeId:"old",locked:false}],episodeOverlays:[],subtitleDocuments:[{episodeId:"e",document:{version:1,language:"zh-CN",lines:[{id:"l",beatId:"b",sourceText:"走吧。",sourceInTick:0,sourceOutTick:T,originClipId:"clip",videoAssetId:"old-asset",takeId:"old",shotId:"shot",variants:[{language:"zh-CN",text:"走吧。",revision:0,manual:true,voice:{assetId:"zh",sourceInTick:0,sourceOutTick:T/2}},{language:"en",text:"Go.",revision:1,manual:true,voice:{assetId:"en",sourceInTick:0,sourceOutTick:T/2}}]}]}}]},
  timeline:{version:1,width:64,height:64,frameRate:{num:30,den:1},audioMode:"mixed",tracks:[{id:"v",kind:"video",clips:[clip]}]}} as unknown as Snapshot;
 const request=vi.fn<(_req:DesktopRequest)=>Promise<DesktopResponse>>().mockResolvedValue({kind:"cancelled"});vi.stubGlobal("aivoraV4",{request});
 const confirm=vi.spyOn(window,"confirm"),container=document.createElement("div");document.body.append(container);const root=createRoot(container);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const render=async(s:Snapshot)=>React.act(async()=>root.render(React.createElement(PortableDelivery,{snapshot:s,plan:compileTimeline(s.timeline),busy:false})));
 const button=()=>Array.from(container.querySelectorAll("button")).find(b=>b.textContent==="导出所选语种交付包")!;
 const pick=()=>container.querySelector<HTMLSelectElement>('[aria-label="语种回片 en shot"]');
 try{
  await render(snapshot);expect(pick()).toBeNull();
  const main=container.querySelector<HTMLDetailsElement>("details.portable-panel")!;
  await React.act(async()=>{main.open=true;main.dispatchEvent(new Event("toggle"));});
  await React.act(async()=>container.querySelector<HTMLInputElement>('[aria-label="选择交付语种 en"]')!.click());
  expect(pick()?.value).toBe("");
  await React.act(async()=>{pick()!.value="new";pick()!.dispatchEvent(new Event("change",{bubbles:true}));});
  expect(pick()?.value).toBe("new");
  confirm.mockReturnValueOnce(false);await React.act(async()=>button().click());expect(request).not.toHaveBeenCalled();
  confirm.mockReturnValueOnce(true);await React.act(async()=>button().click());
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining("en.wav"));
  expect(request).toHaveBeenLastCalledWith({kind:"portableDelivery",projectId:"fixture",revision:4,languages:["zh-CN","en"],manualPictureReviews:[{...languagePictureBasis(snapshot,"en","new"),manualReviewed:true}]});
  request.mockResolvedValueOnce({kind:"lipPicture",projectId:"fixture",revision:4,language:"en",shotId:"shot",ticket:"T1",imageId:"sha256:"+"1".repeat(64),modelRevision:"69963839c0cdb66f63a6530c98a329dc3015138b",url:"aivora-preview://local/T1"});
  await React.act(async()=>container.querySelector<HTMLButtonElement>('[aria-label="生成口型 en shot"]')!.click());
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({kind:"generateLipPicture",basis:expect.objectContaining({language:"en",original:expect.objectContaining({assetId:"old-asset"})})}));
  expect(container.querySelector('video[aria-label="口型试听 en shot"]')?.getAttribute("src")).toBe("aivora-preview://local/T1");
  expect(pick()?.value).toBe("new"); // generating does not select the new result
  await React.act(async()=>{pick()!.value="lip:T1";pick()!.dispatchEvent(new Event("change",{bubbles:true}));});
  confirm.mockReturnValueOnce(true);await React.act(async()=>button().click());
  expect(request).toHaveBeenLastCalledWith({kind:"portableDelivery",projectId:"fixture",revision:4,languages:["zh-CN","en"],reviewedLipTickets:["T1"]});
  await render({...snapshot,project:{...snapshot.project,id:"other"}});expect(pick()).toBeNull();
  await React.act(async()=>button().click());expect(request).toHaveBeenLastCalledWith({kind:"portableDelivery",projectId:"other",revision:4,languages:["zh-CN"]});
 }finally{await React.act(async()=>root.unmount());container.remove();confirm.mockRestore();vi.unstubAllGlobals();}
});
