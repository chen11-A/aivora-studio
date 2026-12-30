import type { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "./json";
import type { DirectorUnitBounds } from "../story/director-units";
import type { DirectorScope } from "../story/director";
import type { FrameRate } from "../timeline";

export type DirectorDraftManifest={
 version:1; id:string; projectId:string; revision:number; sourceHash:string; scope:DirectorScope;
 frameRate:FrameRate; planId:string; bounds:DirectorUnitBounds;
 units:{start:number;end:number;compiledRequestId:string}[];
};
export type DirectorUnitIntent={
 ordinal:number; requestId:string; compiledRequestId:string; targetRevision:string; bodySha256:string;
};
export type DirectorUnitPayload={responseId:string;sha256:string;value:unknown};
export type StoredDirectorDraft={
 manifest:DirectorDraftManifest; ledgerId:string; scopeDigest:string;
 units:{intent:DirectorUnitIntent;payload?:DirectorUnitPayload}[];
};
/** Backend-only, project-local evidence. No credential, proof, transport or
 * charge authority, and no revision/history mutation for partial results. */
export class DirectorDraftStore{
 constructor(private readonly db:DatabaseSync,private readonly transaction:<T>(body:()=>T)=>T){}
 read(revision:number):StoredDirectorDraft|undefined{
  const row=this.db.prepare("SELECT id,manifest,ledger_id,scope_digest FROM director_drafts WHERE basis_revision=?").get(revision) as
   {id:string;manifest:string;ledger_id:string;scope_digest:string}|undefined;
  if(!row)return;
  const manifest=JSON.parse(row.manifest) as DirectorDraftManifest;
  if(manifest.id!==row.id)throw Error("导演草稿标识不匹配，停止恢复。");
  const rows=this.db.prepare("SELECT ordinal,intent,payload FROM director_draft_units WHERE draft_id=? ORDER BY ordinal").all(row.id) as
   {ordinal:number;intent:string;payload:string|null}[];
  return {manifest,ledgerId:row.ledger_id,scopeDigest:row.scope_digest,units:rows.map(({ordinal,intent:json,payload})=>{
   const intent=JSON.parse(json) as DirectorUnitIntent;
   if(intent.ordinal!==ordinal)throw Error("导演单元发送意图顺序损坏，停止恢复。");
   return {intent,...(payload===null?{}:{payload:JSON.parse(payload) as DirectorUnitPayload})};
  })};
 }
 private checkRevision(revision:number){
  if(this.db.prepare("SELECT revision FROM state WHERE singleton=1").get()?.revision!==revision)
   throw Error("导演草稿工程修订已变化。");
 }
 recordIntent(manifest:DirectorDraftManifest,ledgerId:string,scopeDigest:string,intent:DirectorUnitIntent){
  this.transaction(()=>{
   this.checkRevision(manifest.revision);
   this.db.prepare("INSERT OR IGNORE INTO director_drafts(id,basis_revision,manifest,ledger_id,scope_digest) VALUES(?,?,?,?,?)")
    .run(manifest.id,manifest.revision,canonicalJson(manifest),ledgerId,scopeDigest);
   const draft=this.read(manifest.revision)!;
   if(canonicalJson(draft.manifest)!==canonicalJson(manifest)||draft.ledgerId!==ledgerId||draft.scopeDigest!==scopeDigest)
    throw Error("导演草稿的原始分单元、模型范围或账本已变化，禁止替换请求。");
   const old=draft.units[intent.ordinal];
   if(old){
    if(old.payload||canonicalJson(old.intent)!==canonicalJson(intent))throw Error("导演单元已有不同或已完成的发送意图。");
    return;
   }
   if(intent.ordinal!==draft.units.length||draft.units.some(unit=>!unit.payload)||!manifest.units[intent.ordinal]||
    manifest.units[intent.ordinal]!.compiledRequestId!==intent.compiledRequestId)throw Error("只能记录当前尚未完成的下一单元。");
   this.db.prepare("INSERT INTO director_draft_units(draft_id,ordinal,intent) VALUES(?,?,?)").run(manifest.id,intent.ordinal,canonicalJson(intent));
  });
 }
 recordPayload(manifest:DirectorDraftManifest,intent:DirectorUnitIntent,payload:DirectorUnitPayload){
  this.transaction(()=>{
   this.checkRevision(manifest.revision);
   const draft=this.read(manifest.revision),unit=draft?.units[intent.ordinal];
   if(!draft||canonicalJson(draft.manifest)!==canonicalJson(manifest)||!unit||unit.payload||
    canonicalJson(unit.intent)!==canonicalJson(intent))throw Error("导演单元的持久发送意图已变化。");
   if(this.db.prepare("UPDATE director_draft_units SET payload=? WHERE draft_id=? AND ordinal=? AND payload IS NULL")
    .run(canonicalJson(payload),manifest.id,intent.ordinal).changes!==1)throw Error("导演单元候选保存失败。");
  });
 }
}

