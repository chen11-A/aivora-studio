// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { DesktopRequest, RevisionEdit, Snapshot } from "../app/contracts";
import { RoomCutPanel } from "./RoomCutPanel";

it("自动试剪只预览，改剪点需重新生成，确认一次提交整段", async () => {
  const shots = ["进门","放下纸包"].map((title,i) => ({
    title,id:"s"+i,sceneId:"scene",beatIds:[],durationTick:240000,referenceEntityIds:[],lines:[],
  }));
  const s = {
    project:{id:"p"},revision:8,scenes:[{id:"scene",episodeId:"e"}],
    timeline:{version:1,width:640,height:360,frameRate:{num:30,den:1},tracks:[{id:"v",kind:"video",clips:[]}]},
    film:{
      scriptRevision:"rev",candidates:[],adoptions:[],outline:{id:"o",scriptRevision:"rev",beats:[]},
      adoptedProposalId:"plan",proposals:[{id:"plan",scriptRevision:"rev",outlineId:"o",shots}],
    },
    production:{
      activeEpisodeId:"e",takeSelections:[],subtitleDocuments:[],episodeOverlays:[],
      takes:shots.map((shot,i)=>({id:"t"+i,shotId:shot.id,scriptRevision:"rev",outlineId:"o",proposalId:"plan",
        assetId:"a",sourceInTick:i*360000,sourceOutTick:360000+i*240000,referenceCandidateIds:[]})),
    },
    assets:[{id:"a",kind:"video",name:"门口.mp4",durationTick:600000,sha256:"e".repeat(64)}],
  } as unknown as Snapshot;
  const request=vi.fn(async(q:DesktopRequest)=>{
    if (q.kind !== "preview" || !q.roomCut) throw Error("只准预览");
    return {kind:"preview",url:"aivora-preview://local/test",projectId:"p",revision:8,
      durationTick:q.roomCut.choices[0]!.offsetFrames===undefined ? 600000 : 480000};
  });
  const saved=Object.getOwnPropertyDescriptor(window,"aivoraV4");
  vi.stubGlobal("React",React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  Object.defineProperty(window,"aivoraV4",{configurable:true,value:{request}});
  const edit=vi.fn<(command:RevisionEdit,description:string)=>void>();
  const node=document.createElement("div");
  document.body.append(node);
  const root=createRoot(node);
  const find=(word:string)=>Array.from(node.querySelectorAll("button")).find(b=>b.textContent?.includes(word));
  async function click(word:string) {
    await React.act(async()=>{
      const button=find(word);
      expect(button?.disabled).toBe(false);
      button!.click();
    });
  }
  try {
    await React.act(async()=>root.render(<RoomCutPanel snapshot={s} busy={false} edit={edit}/>));
    await React.act(async()=>{
      const details=node.querySelector("details")!;
      details.open=true;
      details.dispatchEvent(new Event("toggle"));
    });
    expect(find("确认采用")).toBeUndefined();
    await click("预览自动试剪");
    expect(request.mock.calls[0]?.[0]).toMatchObject({kind:"preview",revision:8,roomCut:{type:"applyRoomCut"}});
    expect(edit).not.toHaveBeenCalled();
    expect(find("确认采用")).toBeTruthy();
    await React.act(async()=>node.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(find("确认采用")).toBeUndefined();
    expect(node.textContent).toContain("后 15 帧");
    await click("预览自动试剪");
    await click("确认采用");
    expect(request).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0]?.[0]).toMatchObject({type:"applyRoomCut",choices:[
      {takeId:"t0",offsetFrames:0},{takeId:"t1"},
    ]});
  } finally {
    await React.act(async()=>root.unmount());
    node.remove();
    if (saved) Object.defineProperty(window,"aivoraV4",saved);
    else Reflect.deleteProperty(window,"aivoraV4");
    vi.unstubAllGlobals();
  }
});
