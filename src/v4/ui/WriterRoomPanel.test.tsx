// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesktopRequest, RevisionEdit, Snapshot } from "../app/contracts";
import { writerContext, type WriterEntry } from "../story/writer-session";
import type { WriterDraft, WriterReview } from "../story/writers-room";
import { WriterRoomPanel } from "./WriterRoomPanel";

// Layout, duration, script, citations and the rehearsal UI use the real implementation.
vi.mock("./StageView", () => ({ ThreePreview: () => null }));

const first: WriterDraft = {
  round: 1, analysis: ["初稿保留放杯动作。"], shots: [{
    title: "捧杯", location: "房间", cast: ["小雨"], props: ["杯子"], framing: "wide", camera: "向窗", focus: "小雨",
    action: "她捧着杯子。", speaker: "", line: "", start: "双手捧杯", end: "仍在手中", holderIn: "小雨", holderOut: "小雨",
    reveal: "握杯", withhold: "", seconds: 3, sourceQuote: "cradled a mug",
  }, {
    title: "放下", location: "房间", cast: ["小雨"], props: ["杯子"], framing: "close", camera: "向窗", focus: "杯子",
    action: "小雨放下杯子。", speaker: "", line: "", start: "双手捧杯", end: "杯在桌上", holderIn: "小雨", holderOut: "桌面",
    reveal: "不再握杯", withhold: "", seconds: 4, sourceQuote: "She put it down.",
  }],
};
const second: WriterDraft = { ...first, round: 2, analysis: ["保留杯子落在桌面。"] };
const pass: WriterReview = { round: 3, analysis: ["杯子落点明确。"], pass: true, blockers: [] };
const fail: WriterReview = { ...pass, pass: false, blockers: ["镜2必须交代桌子在哪里。"] };

function scene(...results:WriterEntry["result"][]) {
  const entries: WriterEntry[]=[];
  const snapshot={
    project:{id:"p",scriptText:"Her hands cradled a mug. She put it down.",intent:{targetDurationSec:9}},
    film:{scriptRevision:"source",writers:{entries},scriptSources:[]},episodes:[{id:"one"}],
    production:{activeEpisodeId:"one"},revision:8,
    timeline:{width:640,height:360,frameRate:{num:30,den:1}},
  } as unknown as Snapshot;
  results.forEach((result,i)=>{
    const request={brief:"改编原作",targetSeconds:8,round:result.round};
    const {input,...basis}=writerContext(snapshot,request);
    entries.push({...basis,requestId:"req-"+i,responseId:"resp-"+i,createdAt:i,model:"gpt",bodyDigest:"digest"+i,
      brief:request.brief,targetSeconds:request.targetSeconds,stageNotes:input.stageNotes,result});
  });
  return snapshot;
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const act=vi.fn<(_request:DesktopRequest,_description:string)=>Promise<void>>(async()=>{});
const edit=vi.fn<(_command:RevisionEdit,_description:string)=>void>();
const button=(needle:string)=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent?.includes(needle));
const show=(snapshot:Snapshot,dirty=false)=>React.act(async()=>{
  root.render(<WriterRoomPanel snapshot={snapshot} busy={false} dirty={dirty} edit={edit} act={act}/>);
});
const click=(needle:string)=>React.act(async()=>{
  expect(button(needle)?.disabled).toBe(false);
  button(needle)!.click();
});
beforeEach(()=>{
  vi.stubGlobal("React",React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  host=document.createElement("div");
  document.body.append(host);
  root=createRoot(host);
  act.mockClear();
  edit.mockClear();
});
afterEach(async()=>{
  await React.act(async()=>root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("原稿只给一个入口，保存后可以交给导演，仍可展开逐轮核价",async()=>{
  const w=scene();
  await show(w,true);
  expect(button("交给导演")?.disabled).toBe(true);
  await show(w);
  expect(host.querySelectorAll("button")).toHaveLength(1);
  await click("交给导演");
  expect(act).toHaveBeenCalledExactlyOnceWith({
    kind:"autoWriter",projectId:"p",revision:8,brief:host.querySelector("textarea")!.value,targetSeconds:9,
  },"导演正在编剧和审稿");
  await React.act(async()=>{
    const process=host.querySelector<HTMLDetailsElement>(".wr-process")!;
    process.open=true;
    process.dispatchEvent(new Event("toggle"));
  });
  await click("先核价");
  expect(act.mock.calls[1]?.[0]).toMatchObject({kind:"cloudWriter",round:1,targetSeconds:9});
  expect(edit).not.toHaveBeenCalled();
});

it("二稿直接续审，退回后按原要求继续，不通过手工采用",async()=>{
  await show(scene(first,second));
  expect(host.querySelector('[data-testid="writer-staging"]')).toBeNull();
  expect(host.querySelector('input[type="checkbox"]')).toBeNull();
  expect(host.textContent).not.toContain(first.analysis[0]);
  await click("交给导演");
  await show(scene(first,second,fail));
  expect(button("采用第二稿")).toBeUndefined();
  await click("交给导演");
  expect(act).toHaveBeenCalledTimes(2);
  for(const [request] of act.mock.calls)
    expect(request).toEqual({kind:"autoWriter",projectId:"p",revision:8,brief:"改编原作",targetSeconds:8});
  expect(edit).not.toHaveBeenCalled();
});

it("终审通过显示最新稿的实际排练时长，只有本修订核对后才采用",async()=>{
  const w=scene(first,second,pass);
  await show(w);
  expect(host.textContent).toContain("排练 7.00 秒 · 目标 8 秒");
  expect(host.querySelector(".wr-script")?.textContent).toContain("小雨放下杯子");
  expect(host.querySelector('[data-testid="room-stage"]')).toBeTruthy();
  expect(button("交给导演")).toBeUndefined();
  const check=()=>React.act(async()=>host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  expect(button("采用第二稿")?.disabled).toBe(true);
  await check();
  expect(button("采用第二稿")?.disabled).toBe(false);
  await show({...w,revision:9});
  expect(button("采用第二稿")?.disabled).toBe(true);
  await check();
  await click("采用第二稿");
  expect(edit.mock.calls[0]?.[0]).toEqual({type:"adoptWriterDraft",draftId:"req-1",reviewId:"req-2",planReviewed:true});
  expect(act).not.toHaveBeenCalled();
});

it("同稿同问题停下，保留可排练稿和具体冲突",async()=>{
  await show(scene(first,second,fail,second,fail));
  expect(host.querySelector('[data-testid="writer-staging"]')).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("镜2必须交代桌子");
  expect(host.querySelector('[data-testid="room-stage"]')).toBeTruthy();
  expect(button("交给导演")).toBeUndefined();
  expect(button("采用第二稿")).toBeUndefined();
  expect(act).not.toHaveBeenCalled();
  expect(edit).not.toHaveBeenCalled();
});

it("引句大小写误差仍可本地修复，不重新派发",async()=>{
  const received={...first,shots:[first.shots[0],{...first.shots[1],sourceQuote:"she put it down."}]};
  await show(scene({round:1,invalid:"短引无法定位到原文。",received}));
  expect(button("交给导演")).toBeUndefined();
  await click("校正短引");
  expect(edit.mock.calls[0]?.[0]).toMatchObject({type:"repairWriterQuotes",requestId:"req-0",responseId:"resp-0",
    changes:[{shot:2,exact:"She put it down."}]});
  expect(act).not.toHaveBeenCalled();
});

async function stageNotes(value:string){
  const box=host.querySelector<HTMLTextAreaElement>('textarea[aria-label="本机调度修正"]')!;
  await React.act(async()=>{
    box.closest("details")!.open=true;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(box,value);
    box.dispatchEvent(new Event("input",{bubbles:true}));
  });
}

it("只在终审后开放调度，重排后须重新核对，错误行不能沿用上次预览",async()=>{
  const w=scene(first,second,pass);
  await show(w);
  expect(host.querySelector<HTMLDetailsElement>('[data-testid="writer-staging"]')!.open).toBe(false);
  const check=host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await React.act(async()=>check.click());
  const notes="1|机位|站在窗边\n2|机位|向桌面俯拍";
  await stageNotes(notes);
  expect(check.checked).toBe(false);
  expect(button("采用第二稿")?.disabled).toBe(true);
  expect(host.textContent).toContain("GPT 只审过原稿");
  expect(host.textContent).toContain("排练 7.00 秒");
  expect(host.querySelector(".wr-preview")?.textContent).toContain("向桌面俯拍");
  expect(host.querySelector('[data-testid="room-stage"]')).toBeTruthy();
  await React.act(async()=>check.click());
  await stageNotes("1|台词|替换原句");
  expect(host.querySelector('[role="alert"]')).toBeTruthy();
  expect(host.querySelector('[data-testid="room-stage"]')).toBeNull();
  expect(button("采用第二稿")?.disabled).toBe(true);
  expect(check.disabled).toBe(true);
  await stageNotes(notes);
  expect(check.checked).toBe(false);
  await React.act(async()=>check.click());
  await click("采用第二稿");
  expect(edit.mock.calls[0]?.[0]).toEqual({type:"adoptWriterDraft",draftId:"req-1",reviewId:"req-2",
    planReviewed:true,stagingNotes:notes});
  expect(second.shots.map(s=>s.camera)).toEqual(["向窗","向窗"]);
  expect(act).not.toHaveBeenCalled();
});

it("调度修正在修订变化后不套用，还原后沿用原采用命令",async()=>{
  const w=scene(first,second,pass);
  await show(w);
  await stageNotes("1|机位|朝左侧窗户");
  await show({...w,revision:w.revision+1});
  const box=host.querySelector<HTMLTextAreaElement>('textarea[aria-label="本机调度修正"]')!;
  expect(box.value).toBe("");
  await stageNotes("1|机位|站在窗边");
  await click("还原终审稿");
  expect(box.value).toBe("");
  expect(host.textContent).not.toContain("GPT 只审过原稿");
  await React.act(async()=>host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  await click("采用第二稿");
  expect(edit.mock.calls[0]?.[0]).not.toHaveProperty("stagingNotes");
  expect(act).not.toHaveBeenCalled();
});
