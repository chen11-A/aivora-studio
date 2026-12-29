import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FlowNotesQuerySchema, FlowTaskSchema, type FlowNotesQuery, type FlowTask } from "../../shared/flow-notes";
import type { ProjectStore } from "../storage/project-store";

// Local profile only. No payloads, credentials, browser history, project file writes or automatic polling.
// Each revision is a separate create-exclusive file. A partial write fails closed, never grants authority.
export class FlowNotes {
  constructor(private readonly root:string,private readonly projects:ProjectStore) {}
  private folder(projectId:string,episodeId:string,shotId:string) {
    const dir=this.projects.resolveProjectDir(projectId);
    if (!dir) throw Error("作品目录已变化。");
    const scope=createHash("sha256").update(JSON.stringify([dir,projectId,episodeId,shotId])).digest("hex");
    return path.join(this.root,scope);
  }
  private entries(folder:string) {
    if (!existsSync(folder)) return [];
    if (!lstatSync(folder).isDirectory()) throw Error("本机记录目录不可用。");
    const latest=new Map<string,FlowTask>();
    for (const file of readdirSync(folder)) {
      const row=file.match(/^([a-f0-9-]{36})\.(\d+)\.json$/);
      if (!row || (latest.get(row[1]!)?.revision??-1)>=Number(row[2])) continue;
      const location=path.join(folder,file);
      const info=lstatSync(location);
      if (!info.isFile() || info.size>32768) throw Error("本机记录异常，请先核对。");
      const decoded=FlowTaskSchema.parse(JSON.parse(readFileSync(location,"utf8")));
      if (decoded.id!==row[1] || decoded.revision!==Number(row[2])) throw Error("本机记录版本不一致。");
      latest.set(decoded.id,decoded);
    }
    return [...latest.values()].sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }
  find(projectId:string,episodeId:string,shotId:string,manifestSha:string,localTaskId?:string) {
    const tasks=this.entries(this.folder(projectId,episodeId,shotId));
    const note=tasks.find(t=>t.id===localTaskId);
    if (note && note.manifestSha!==manifestSha) throw Error("本机待核单与当前清单摘要不一致，已停止关联。");
    return note;
  }
  add(projectId:string,episodeId:string,shotId:string,record:FlowTask) {
    const folder=this.folder(projectId,episodeId,shotId);
    mkdirSync(folder,{recursive:true});
    if (!lstatSync(folder).isDirectory()) throw Error("本机记录目录不可用。");
    const item=FlowTaskSchema.parse(record);
    writeFileSync(path.join(folder,item.id+"."+item.revision+".json"),JSON.stringify(item),{flag:"wx",mode:0o600});
  }
  review(projectId:string,episodeId:string,raw:FlowNotesQuery) {
    const {shotId,change}=FlowNotesQuerySchema.parse(raw);
    const ws=this.projects.openProject(projectId);
    if (!ws.shots.some(s=>s.id===shotId && s.episodeId===episodeId)) throw Error("镜头归属已变化。");
    const folder=this.folder(projectId,episodeId,shotId);
    const tasks=this.entries(folder);
    if (change) {
      const old=tasks.find(t=>t.id===change.taskId);
      if (!old || old.revision!==change.revision) throw Error("记录已变化，请重新核对。");
      const r=change.receipt;
      if (r.remoteId && r.output!==undefined && tasks.some(t=>t.id!==old.id && t.receipt?.remoteId===r.remoteId &&
        t.receipt?.output===r.output)) throw Error("本镜其他交接已记录相同任务和输出，请人工核对。");
      const next={...old,revision:old.revision+1,receipt:r,updatedAt:new Date().toISOString()};
      this.add(projectId,episodeId,shotId,next);
      Object.assign(old,next);
    }
    return tasks.map(t=>({...t,linkedVersions:ws.takes.filter(take=>take.shotId===shotId &&
      take.kind==="video" && take.providerInfo.startsWith("Flow 手动关联") &&
      take.providerInfo.includes(" · 包 "+t.manifestSha+" · ")).map(take=>take.versionNumber)}));
  }
}
