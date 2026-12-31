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
