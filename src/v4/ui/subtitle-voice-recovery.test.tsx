// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {compileTimeline,type TimelineDocument} from "../timeline";
import type {RevisionEdit,Snapshot} from "../app/contracts";
import {SubtitlePanel} from "./SubtitlePanel";

it("lets the editor explicitly clear orphaned subtitle voice, even with zero lines; cancel does not change the timeline",async()=>{
 const timeline:TimelineDocument={version:1,width:64,height:36,frameRate:{num:30,den:1},audioMode:"tracks",
   tracks:[{id:"v",kind:"video",clips:[{id:"p",assetId:"video",sourceInTick:0,sourceOutTick:240000,timelineStartTick:0}]},
    {id:"subtitle-voice:removed",kind:"audio",clips:[{id:"dub",assetId:"wav",sourceInTick:0,sourceOutTick:24000,timelineStartTick:0,audioRole:"dialogue"}]}]};
 const snapshot={project:{id:"p"},revision:2,assets:[],film:{proposals:[]},timeline,
  production:{activeEpisodeId:"e",subtitleDocuments:[{episodeId:"e",document:{version:1,language:"zh",lines:[]}}]}} as unknown as Snapshot;
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 const edit=vi.fn<(cmd:RevisionEdit,description:string)=>void>();
 const confirm=vi.spyOn(window,"confirm");
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const show=async(s:Snapshot)=>React.act(async()=>root.render(React.createElement(SubtitlePanel,
   {snapshot:s,plan:compileTimeline(s.timeline),frameTick:8000,busy:false,edit,exportSrt:()=>{}})));
 const clear=()=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent==="移除已应用的字幕配音轨");
 try{
  await show(snapshot);expect(clear()).toBeDefined();expect(clear()!.disabled).toBe(false);
  confirm.mockReturnValueOnce(false);await React.act(async()=>clear()!.click());expect(edit).not.toHaveBeenCalled();
  confirm.mockReturnValueOnce(true);await React.act(async()=>clear()!.click());
  expect(edit).toHaveBeenCalledExactlyOnceWith({type:"clearAppliedSubtitleVoiceTracks"},"移除已应用的字幕配音轨");
  await show({...snapshot,timeline:{...timeline,tracks:timeline.tracks.slice(0,1)}});expect(clear()).toBeUndefined();
 }finally{await React.act(async()=>root.unmount());host.remove();confirm.mockRestore();vi.unstubAllGlobals();}
});

it("saving a text-only change through the manual editor drops only that variant's voice; never creates or edits tracks",async()=>{
 const timeline:TimelineDocument={version:1,width:64,height:36,frameRate:{num:30,den:1},audioMode:"tracks",
  tracks:[{kind:"video",id:"v",clips:[{id:"p",assetId:"v",sourceInTick:0,sourceOutTick:240000,timelineStartTick:0}]}]};
 const voice={assetId:"wav",sourceInTick:0,sourceOutTick:24000};
 const english={language:"en-US",text:"Stop.",revision:1,manual:true,voice},chinese={language:"zh",text:"停。",revision:0,manual:true,voice};
 const row={id:"l",originClipId:"p",shotId:"p",beatId:"b",videoAssetId:"v",sourceInTick:0,sourceOutTick:240000,sourceText:"停。",variants:[chinese,english]};
 const doc={version:1,language:"en-US",lines:[row]},snapshot={project:{id:"p"},revision:4,assets:[],film:{proposals:[]},
   timeline,production:{activeEpisodeId:"e",subtitleDocuments:[{episodeId:"e",document:doc}]}} as unknown as Snapshot;
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const edit=vi.fn<(cmd:RevisionEdit,description:string)=>void>();
 try{
  await React.act(async()=>root.render(React.createElement(SubtitlePanel,{snapshot,plan:compileTimeline(timeline),frameTick:8000,busy:false,edit,exportSrt:()=>{}})));
  const sel=host.querySelector<HTMLSelectElement>('select[aria-label="选择字幕条目"]')!;
  await React.act(async()=>{sel.value="l";sel.dispatchEvent(new Event("change",{bubbles:true}));});
  const text=host.querySelector<HTMLInputElement>('input[aria-label="字幕人工译文"]')!;
  const save=Array.from(host.querySelectorAll("button")).find(b=>b.textContent==="保存人工语言版本")!;
  async function typeAndSave(value:string){
   await React.act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(text,value);text.dispatchEvent(new Event("input",{bubbles:true}));});
   expect(save.disabled).toBe(false);await React.act(async()=>save.click());
   const command=edit.mock.calls.at(-1)?.[0];if(command?.type!=="setEpisodeSubtitles")throw Error("Expected one subtitle-only command");
   return command.document.lines[0]!.variants;
  }
  expect((await typeAndSave("Stop.")).find(v=>v.language==="en-US")?.voice).toEqual(voice);
  const variants=await typeAndSave("Go.");
  expect(variants.find(v=>v.language==="en-US")?.voice).toBeUndefined();
  expect(variants.find(v=>v.language==="zh")).toEqual(chinese);expect(edit).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain("移除已应用的字幕配音轨"); // Bound but never adopted.
 }finally{await React.act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();}
});
