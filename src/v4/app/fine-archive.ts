import { canonicalJson } from "../core/json";
import { digest } from "../providers/contracts";
import type { RuntimeStore } from "../providers";
import type { FineArchive } from "./fine-contract";

// These are project-scoped edit opinions, never an observation of an adopted timeline.
// Require the original validated model payload, receipt, and originating instance.
export function readOpinion(store:RuntimeStore,projectId:string,basis:string,owns:(id:string)=>boolean) {
  const rows=store.ledger.database.prepare(`SELECT u.request_id,u.response_id,u.payload_json,d.validated_payload_sha256
    FROM unclaimed_receipts u JOIN provider_dispatch d USING(request_id)
    WHERE u.project_id=? AND u.target_id=? AND u.task='vision' AND u.claimed_at IS NOT NULL
      AND u.response_id=d.response_id AND d.state='candidate'`).all(projectId,"cut:"+basis);
  if(!rows.length)return;
  const row=rows[0]!;
  const result=JSON.parse(String(row.payload_json)) as FineArchive;
  if(rows.length!==1||result.basis!==basis||result.responseId!==row.response_id||result.requestId!==row.request_id||
     !owns(result.requestId)||digest(canonicalJson(result.opinion))!==row.validated_payload_sha256)
    throw Error("原精剪回执不完整或来源不符。请核对原单，不能重发。");
  return result;
}
export function cutWritten(store:RuntimeStore,projectId:string,owns:(id:string)=>boolean){
  return (id:string,response:string,basis:string,sha:string)=>{
    const record=readOpinion(store,projectId,basis,owns);
    return !!record&&record.requestId===id&&record.responseId===response&&digest(canonicalJson(record.opinion))===sha;
  };
}
