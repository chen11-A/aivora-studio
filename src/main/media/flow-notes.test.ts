import { mkdtempSync,rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { expect,it } from "vitest";
import type { ProjectStore } from "../storage/project-store";
import { FlowNotes } from "./flow-notes";

it("本机空白与零分开，旧修订与错包失败，换目录不串账，不触发关联",()=>{
  const root=mkdtempSync(path.join(tmpdir(),"aivora-notes-"));
  try {
    let dir="a";
    const projects={resolveProjectDir:()=>dir,openProject:()=>({shots:[{id:"s",episodeId:"e"}],takes:[]})} as unknown as ProjectStore;
    const notes=new FlowNotes(root,projects);
    const task={id:randomUUID(),manifestSha:"a".repeat(64),promptSha:"b".repeat(64),createdAt:new Date().toISOString(),
      seconds:3,model:"model",slots:[],revision:0};
    notes.add("p","e","s",task);
    const reopened=new FlowNotes(root,projects);
    expect(reopened.review("p","e",{shotId:"s"})[0]?.receipt).toBeUndefined();
    const change={taskId:task.id,revision:0,receipt:{credits:0,slotsChecked:false,contextChecked:false,status:"unknown" as const}};
    expect(reopened.review("p","e",{shotId:"s",change})[0]).toMatchObject({revision:1,linkedVersions:[],receipt:{credits:0}});
    expect(()=>notes.review("p","e",{shotId:"s",change})).toThrow(/记录已变化/);
    expect(()=>notes.find("p","e","s","f".repeat(64),task.id)).toThrow(/摘要/);
    dir="b";
    expect(notes.review("p","e",{shotId:"s"})).toEqual([]);
  }finally{rmSync(root,{recursive:true,force:true});}
});
