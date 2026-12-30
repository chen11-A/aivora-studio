// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {AudioInspector} from "./AudioInspector";
import type {RevisionEdit,Snapshot} from "../app/contracts";
import type {TimelineDocument} from "../timeline";
it("ordinary gain, clip mute and track mute controls retain separate committed state; derived voice is protected",async()=>{
 const clip={id:"fx-a",assetId:"a",sourceInTick:0,sourceOutTick:24000,timelineStartTick:0,audioRole:"sfx" as const,gain:.4};
 const original:TimelineDocument={version:1,width:640,height:360,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[
  {id:"fx",kind:"audio",clips:[clip,{...clip,id:"fx-b",timelineStartTick:24000,gain:.7}]},
  {id:"subtitle-voice:line",kind:"audio",clips:[{...clip,id:"subtitle-voice-clip:line",audioRole:"dialogue",gain:1}]}]};
 const edit=vi.fn<(command:RevisionEdit,description:string)=>void>();
 const el=document.createElement("div");document.body.append(el);const root=createRoot(el);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const render=(timeline:TimelineDocument,revision:number)=>React.act(async()=>root.render(React.createElement(AudioInspector,
   {snapshot:{revision,timeline,assets:[{id:"a",kind:"audio",name:"声源"}]} as unknown as Snapshot,frameTick:8000,frame:0,busy:false,edit,importAudio:()=>{}})));
 const trackMute=()=>el.querySelector<HTMLButtonElement>('button[aria-label="整轨静音 fx"]')!;
 const clipMute=()=>el.querySelector<HTMLButtonElement>('button[aria-label="片段静音 fx-a"]')!;
 const input=()=>el.querySelector<HTMLInputElement>('input[aria-label="片段音量倍率 fx-a"]')!;
 const apply=()=>Array.from(el.querySelector('[data-clip-id="fx-a"]')!.querySelectorAll("button")).find(b=>b.textContent==="应用音量")!;
 const change=(value:string)=>React.act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input(),value);input().dispatchEvent(new Event("input",{bubbles:true}));});
 try{
  await render(original,1);expect(input().value).toBe("0.4");expect(apply().disabled).toBe(true);expect(trackMute().getAttribute("aria-pressed")).toBe("false");expect(clipMute().getAttribute("aria-pressed")).toBe("false");
  expect(el.querySelector('[aria-label="整轨静音 subtitle-voice:line"]')).toBeNull();expect(el.querySelector('[aria-label="片段音量倍率 subtitle-voice-clip:line"]')).toBeNull();
  expect(el.textContent).toContain("在字幕面板重新应用或移除");
  await change(".375");expect(apply().disabled).toBe(false);await React.act(async()=>apply().click());expect(edit).toHaveBeenLastCalledWith({type:"setAudioGain",trackId:"fx",clipId:"fx-a",gain:.375},"修改独立音频音量");
  const updated={...original,tracks:[{...original.tracks[0]!,clips:[{...clip,gain:.375},original.tracks[0]!.clips[1]!]},original.tracks[1]!]};
  await render(updated,2);expect(input().value).toBe("0.375");
  await React.act(async()=>clipMute().click());expect(edit).toHaveBeenLastCalledWith({type:"setAudioClipMuted",trackId:"fx",clipId:"fx-a",muted:true},"静音独立音频片段");
  const muted:TimelineDocument={...updated,tracks:[{...updated.tracks[0]!,clips:[{...updated.tracks[0]!.clips[0]!,muted:true},updated.tracks[0]!.clips[1]!]},updated.tracks[1]!]};
  await render(muted,3);expect(clipMute().getAttribute("aria-pressed")).toBe("true");expect(input().value).toBe("0.375");
  await React.act(async()=>trackMute().click());expect(edit).toHaveBeenLastCalledWith({type:"setAudioTrackMuted",trackId:"fx",muted:true},"静音整条独立音轨");
  await render({...muted,tracks:[{...muted.tracks[0]!,muted:true},muted.tracks[1]!]},4);
  expect(trackMute().getAttribute("aria-pressed")).toBe("true");expect(clipMute().getAttribute("aria-pressed")).toBe("true");expect(el.querySelector('[data-clip-id="fx-b"]')?.textContent).toContain("整轨静音中");
  await React.act(async()=>trackMute().click());expect(edit).toHaveBeenLastCalledWith({type:"setAudioTrackMuted",trackId:"fx",muted:false},"恢复独立音轨");
  await render(muted,5);expect(clipMute().getAttribute("aria-pressed")).toBe("true");expect(trackMute().getAttribute("aria-pressed")).toBe("false");
  await change(".625");await render(original,6);expect(input().value).toBe("0.4");expect(apply().disabled).toBe(true);
 }finally{await React.act(async()=>root.unmount());el.remove();vi.unstubAllGlobals();}
});
