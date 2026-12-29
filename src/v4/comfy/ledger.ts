import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { canonicalJson } from "../core/json";
import { parsePrepared,type PreparedComfyJob } from "./workflow";
export type ComfyState="uploading"|"submitting"|"accepted"|"unknown"|"candidate"|"stale"|"failed"|"cancel-requested"|"cancelled";
export interface ComfyReceipt{
  job_id:string;
  scope_json:string;
  target_json:string;
  output_node:string;
  output_kind:"image"|"video";
  planned_id:string;
  native_id:string|null;
  state:ComfyState;
}
export class ComfyLedger{
  private readonly db:DatabaseSync;
  constructor(path:string,readOnly=false){
    this.db=new DatabaseSync(path,{readOnly});
    if(readOnly){this.db.exec("PRAGMA busy_timeout=5000;");return;}
    this.db.exec(`PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS comfy_dispatch(
        job_id TEXT PRIMARY KEY NOT NULL,scope_json TEXT NOT NULL,target_json TEXT NOT NULL,output_node TEXT NOT NULL,
        output_kind TEXT NOT NULL,planned_id TEXT UNIQUE NOT NULL,native_id TEXT UNIQUE,
        state TEXT NOT NULL CHECK(state IN ('uploading','submitting','accepted','unknown','candidate','stale','failed','cancel-requested','cancelled'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS comfy_production_prepared (
        job_id TEXT PRIMARY KEY NOT NULL, prepared_json TEXT NOT NULL CHECK(json_valid(prepared_json)),
        context_json TEXT NOT NULL CHECK(json_valid(context_json))
      ) STRICT;`);
  }
  close():void{this.db.close();}
  find(id:string):ComfyReceipt|undefined{return this.db.prepare("SELECT * FROM comfy_dispatch WHERE job_id=?").get(id) as unknown as ComfyReceipt|undefined;}
  /** Approved graph and minimal project context only, never media bytes or absolute paths.
   * Written before any POST; a reopened worker may only recover the existing request. */
  rememberProduction(job:PreparedComfyJob,context:unknown):void {
    parsePrepared(job);
    const prepared=canonicalJson(job),body=canonicalJson(context);
    this.db.prepare("INSERT OR IGNORE INTO comfy_production_prepared VALUES(?,?,?)").run(job.id,prepared,body);
    const stored=this.db.prepare("SELECT prepared_json,context_json FROM comfy_production_prepared WHERE job_id=?").get(job.id);
    if(stored?.prepared_json!==prepared||stored.context_json!==body)throw Error("Worker 请求已绑定不同的工程依据。");
  }
  recallProduction(jobId:string):{job:PreparedComfyJob;context:unknown}|null{
    const record=this.db.prepare("SELECT prepared_json,context_json FROM comfy_production_prepared WHERE job_id=?").get(jobId);
    if(!record)return null;
    const job=JSON.parse(String(record.prepared_json)) as PreparedComfyJob;
    if(job.id!==jobId)throw Error("Worker 已保存请求身份无效。");
    parsePrepared(job);
    return {job,context:JSON.parse(String(record.context_json)) as unknown};
  }
  reserve(job:PreparedComfyJob):ComfyReceipt{
    const id=randomUUID();
    try{this.db.prepare("INSERT INTO comfy_dispatch VALUES(?,?,?,?,?,?,NULL,'uploading')").run(job.id,canonicalJson(job.instance),canonicalJson(job.target),job.outputNodeId,job.outputKind,id);}
    catch(error){if(this.find(job.id))throw new Error("该 Worker 请求已有受理记录，禁止重复派发。");throw error;}
    return this.find(job.id)!;
  }
  submit(id:string):boolean{return this.change(id,"submitting",["uploading"]);}
  accept(id:string,nativeId:string):void{
    const r=this.db.prepare("UPDATE comfy_dispatch SET native_id=?,state='accepted' WHERE job_id=? AND state IN ('submitting','unknown') AND (native_id IS NULL OR native_id=?)").run(nativeId,id,nativeId);
    if(r.changes!==1)throw new Error("Worker 原生任务身份冲突。");
  }
  change(id:string,state:ComfyState,from:readonly ComfyState[]):boolean{
    const result=this.db.prepare(`UPDATE comfy_dispatch SET state=? WHERE job_id=? AND state IN (${from.map(()=>"?").join(",")})`).run(state,id,...from);
    return result.changes===1;
  }
}
