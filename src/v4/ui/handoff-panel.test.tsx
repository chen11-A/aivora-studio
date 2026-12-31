// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {it,expect,vi} from "vitest";
import {HandoffPanel} from "./HandoffPanel";
import {compileTimeline,type TimelineDocument} from "../timeline";
import type {DesktopResponse,HandoffFormat,Snapshot} from "../app/contracts";

it("defaults to ordinary, rejects known incompatible plans without fallback, retains historical format receipt",async()=>{
 const native:TimelineDocument={version:1,frameRate:{num:30,den:1},width:640,height:360,audioMode:"native",
  tracks:[{id:"v",kind:"video",clips:[{id:"shot",assetId:"video",sourceInTick:0,sourceOutTick:480000,timelineStartTick:0}]}]};
 const mixed:TimelineDocument={...native,audioMode:"mixed",tracks:[
  {id:"v",kind:"video",clips:[{...native.tracks[0]!.clips[0]!,audio:{participation:"mute",gain:1}}]},
  {id:"voice",kind:"audio",clips:[{id:"take",assetId:"voice",sourceInTick:0,sourceOutTick:240000,timelineStartTick:0,audioRole:"dialogue",gain:1}]}]};
 const snapshot={revision:2,production:{activeEpisodeId:"ep"}} as Snapshot;
 const onExport=vi.fn<(format:HandoffFormat)=>void>();
 const receipt={kind:"handoff",format:"kdenlive",projectId:"p",revision:1,episodeId:"ep",
  result:{directory:"compat",timelinePath:"compat/timeline.otio",manifestPath:"compat/manifest.json",originalPackagePath:"compat/original",
   receivingClient:"not-tested",limitations:[],proxyCount:1,originalMediaBytes:100,proxyBytes:200,stemCount:1,stemBytes:384000}} as Extract<DesktopResponse,{kind:"handoff"}>;
 const container=document.createElement("div");document.body.append(container);const root=createRoot(container);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const render=(document:TimelineDocument,blockedSubtitles=false)=>React.act(async()=>root.render(React.createElement(HandoffPanel,
  {plan:compileTimeline(document),snapshot,blockedSubtitles,blockedOverlay:false,busy:false,onExport,receipt})));
 const select=()=>container.querySelector<HTMLSelectElement>('select[aria-label="可编辑交付格式"]')!;
 const button=()=>container.querySelector<HTMLButtonElement>("button")!;
 const reason=()=>container.querySelector('[data-testid="handoff-block-reason"]')?.textContent;
 try{
  await render(native);expect(select().value).toBe("otio");expect(button().disabled).toBe(false);
  await React.act(async()=>button().click());expect(onExport).toHaveBeenLastCalledWith("otio");
  await React.act(async()=>{select().value="kdenlive";select().dispatchEvent(new Event("change",{bubbles:true}));});
  expect(button().disabled).toBe(true);expect(reason()).toContain("无参与原声");
  await React.act(async()=>button().click());expect(onExport).toHaveBeenCalledTimes(1);
  await render(mixed);expect(select().value).toBe("kdenlive");expect(button().disabled).toBe(false);expect(reason()).toBeUndefined();
  await React.act(async()=>button().click());expect(onExport).toHaveBeenLastCalledWith("kdenlive");
  expect(container.textContent).toContain("26.12.0 重开项目后混音器可能误显示为未静音");
  await render({...mixed,tracks:[mixed.tracks[0]!,{...mixed.tracks[1]!,muted:true}]});
  expect(button().disabled).toBe(true);expect(reason()).toContain("音轨静音");expect(reason()).toContain("成片 MP4");
  await React.act(async()=>button().click());expect(onExport).toHaveBeenCalledTimes(2);
  await render(mixed,true);expect(button().disabled).toBe(true);expect(select().value).toBe("kdenlive");
  const subtitleReason=reason();
  expect(subtitleReason).toContain("多语言可移植交付（字幕与代表音轨分开）");
  expect(subtitleReason).toContain("视频母版、各语种 SRT/ASS 和已有独立 WAV 音轨");
  expect(subtitleReason).toContain("不是可编辑原剪辑工程");
  await React.act(async()=>button().click());expect(onExport).toHaveBeenCalledTimes(2);
  await React.act(async()=>{select().value="otio";select().dispatchEvent(new Event("change",{bubbles:true}));});
  expect(button().disabled).toBe(true);expect(reason()).toBe(subtitleReason);
  await React.act(async()=>button().click());
  expect(container.querySelector('[data-testid="handoff-result"]')?.textContent).toContain("修订 1（历史版本）");
  expect(container.querySelector('[data-testid="handoff-result"]')?.getAttribute("data-format")).toBe("kdenlive");
  expect(onExport).toHaveBeenCalledTimes(2);
 }finally{await React.act(async()=>root.unmount());container.remove();vi.unstubAllGlobals();}
});
