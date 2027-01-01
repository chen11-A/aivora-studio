import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function ownerFile(root: string, id: string) {
  if (!id) throw Error("请求无编号。");
  return join(root, createHash("sha256").update(id).digest("hex"));
}
export function ownsRequest(root: string, id: string, instance: string) {
  try { return !!instance && readFileSync(ownerFile(root,id),"utf8") === instance; }
  catch { return false; }
}
export function bindRequest(root: string, id: string, instance: string) {
  mkdirSync(root,{recursive:true});
  if (!instance) throw Error("未识别请求来源。");
  try { writeFileSync(ownerFile(root,id),instance,{flag:"wx",mode:0o600}); }
  catch (error) {
    if (!ownsRequest(root,id,instance)) throw error;
  }
}

import type { RuntimeStore } from "../providers";
export function scopeRequests(runtimeStore:RuntimeStore,ownerRoot:string,requireInstance:()=>string,getEpoch:()=>number) {
  const epoch = getEpoch();
  const instance = requireInstance();
  const scoped = Object.create(runtimeStore) as RuntimeStore;
  scoped.authorizeRequest = (...args) => {
    if (epoch !== getEpoch() || requireInstance() !== instance) throw Error("工程会话已失效。");
    bindRequest(ownerRoot,args[0].id,instance);
    return runtimeStore.authorizeRequest(...args);
  };
  return scoped;
}
