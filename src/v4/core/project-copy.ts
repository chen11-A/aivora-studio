import { backup, DatabaseSync } from "node:sqlite";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { inspectProjectIdentity, PROJECT_DB_FILENAME } from "./repository";
import { verifyManagedMedia } from "./media";
import { fileDigest } from "./provenance";
import type { ProjectAsset } from "./types";

async function copyTree(src:string, dest:string, prefix:string, files:Record<string,string>) {
  const meta=await lstat(src);
  if (!meta.isDirectory()) throw Error("素材目录不是普通目录。");
  await mkdir(dest);
  for (const name of await readdir(src)) {
    const from=join(src,name), to=join(dest,name), key=prefix+"/"+name;
    const info=await lstat(from);
    if (info.isDirectory()) { await copyTree(from,to,key,files); continue; }
    if (!info.isFile() || info.nlink!==1) throw Error("素材包含链接，停止创建副本。");
    const sha=fileDigest(from).sha256;
    await copyFile(from,to,constants.COPYFILE_EXCL);
    if (fileDigest(to).sha256!==sha) throw Error("副本文件摘要不符。");
    files[key]=sha;
  }
}

// SQLite online backup captures committed WAL pages. Publish the DB name last.
// Incomplete private directories remain for diagnosis, never delete a source path.
export async function copyProject(sourceDirectory:string, existingParent:string, expected?:ReturnType<typeof inspectProjectIdentity>) {
  const source=await realpath(sourceDirectory), parent=await realpath(existingParent);
  const rel=relative(source,parent);
  if (!isAbsolute(rel) && rel!==".." && !rel.startsWith(".."+sep)) throw Error("副本不能保存在原工程内。");
  const identity=inspectProjectIdentity(source);
  if (expected && (identity.instance!==expected.instance || identity.projectId!==expected.projectId || identity.revision!==expected.revision)) throw Error("源工程已更换。");
  const directory=await mkdtemp(join(parent,"AIVORA-copy-"));
  const staging=join(directory,"pending.sqlite");
  const db=new DatabaseSync(join(source,PROJECT_DB_FILENAME),{readOnly:true});
  try { await backup(db,staging); } finally { db.close(); }
  const copy=new DatabaseSync(staging,{readOnly:true});
  const assets=new Map<string,ProjectAsset>();
  function collect(value:unknown):void {
    if (!value || typeof value!=="object") return;
    const a=value as Partial<ProjectAsset>;
    if (a.relativePath?.startsWith("media/") && a.id && a.sha256 && a.kind)
      assets.set(JSON.stringify(a),a as ProjectAsset);
    for (const child of Object.values(value)) collect(child);
  }
  try {
    if (copy.prepare("PRAGMA integrity_check").get()?.integrity_check!=="ok") throw Error("副本数据库损坏。");
    const row=copy.prepare("SELECT revision,content FROM state WHERE singleton=1").get();
    const state=JSON.parse(String(row?.content));
    if (state.project.id!==identity.projectId || row?.revision!==identity.revision) throw Error("备份期间工程已变更。");
    collect(state);
    for (const h of copy.prepare("SELECT forward_json,inverse_json FROM history").iterate()) {
      collect(JSON.parse(String(h.forward_json)));
      collect(JSON.parse(String(h.inverse_json)));
    }
  } finally { copy.close(); }
  const files:Record<string,string>={};
  const names=await readdir(source);
  for (const key of ["media","vfr"]) {
    if (names.includes(key)) await copyTree(join(source,key),join(directory,key),key,files);
    else if (key==="media") await mkdir(join(directory,key));
  }
  if ((await verifyManagedMedia(directory,[...assets.values()])).length) throw Error("素材或历史引用不完整，副本未发布。");
  const latest=inspectProjectIdentity(source);
  if (latest.instance!==identity.instance || latest.revision!==identity.revision) throw Error("复制期间源工程发生变化。");
  await writeFile(join(directory,"copy-manifest.json"),JSON.stringify({
    schema:1,projectId:identity.projectId,revision:identity.revision,files,
    scope:"v4 SQLite / media / vfr；不含外部技能、账户、远端授权与未入库文件"
  },null,2),{flag:"wx"});
  await rename(staging,join(directory,PROJECT_DB_FILENAME));
  return {directory,projectId:identity.projectId,revision:identity.revision};
}

