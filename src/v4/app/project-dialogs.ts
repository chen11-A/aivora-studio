import { dialog, type BrowserWindow } from "electron";
import { mkdir, mkdtemp, rm, writeFile, readFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeStore } from "../providers";
import type { DesktopRequest, DesktopResponse, WorkerRequest, WorkerResponse } from "./contracts";
import { ownsRequest } from "./request-owner";
import { copyProject } from "../core/project-copy";
import { inspectProjectIdentity } from "../core/repository";
type Send = (request:WorkerRequest)=>Promise<WorkerResponse>;
export async function replayUnclaimedReceipts(runtimeStore:RuntimeStore,ownerRoot:string,requireInstance:()=>string,send:Send,response: Extract<WorkerResponse, { kind: "project" }>): Promise<Extract<WorkerResponse, { kind: "project" }> & {lastProjectWarning?:string}> {
  const instance = requireInstance();
  const pending = runtimeStore.listUnclaimedReceipts(response.snapshot.project.id);
  const unclaimed = pending.filter(r => ownsRequest(ownerRoot,r.requestId,instance));
  const warning = pending.length !== unclaimed.length ? {lastProjectWarning:"部分回执属于其他副本或来源不明，已保留待核对，不自动认领。"} : {};
  if (!unclaimed.length) return { ...response,...warning };
  const ingested = await send({ kind: "ingestReceipts", projectId: response.snapshot.project.id, receipts: unclaimed });
  if (ingested.kind === "receiptsIngested") {
    if (ingested.directory !== response.directory || ingested.snapshot.project.id !== response.snapshot.project.id ||
        requireInstance() !== instance) throw Error("回执归属发生变化，停止认领。");
    const submitted = new Set(unclaimed.map(r=>r.receiptId));
    for (const receiptId of ingested.claimedIds) {
      if (!submitted.has(receiptId)) throw Error("回执编号不属于本次恢复。");
      runtimeStore.markReceiptClaimed(receiptId);
    }
    return { kind: "project", directory: ingested.directory, snapshot: ingested.snapshot,...warning };
  }
  return response;
}

export async function copyDialog(win:BrowserWindow,request:Extract<DesktopRequest,{kind:"backupProject"|"restoreProject"}>,activeDirectory:string|undefined,activeProjectId:string|undefined,activeRevision:number|undefined,requireInstance:()=>string):Promise<DesktopResponse> {
  let source:string;
  if (request.kind==="backupProject") {
    if (!activeDirectory || activeProjectId!==request.projectId || activeRevision!==request.revision)
      throw Error("请刷新当前工程后再备份。");
    source=activeDirectory;
  } else {
    const selected=await dialog.showOpenDialog(win,{title:"选择 v4 工程副本，原件不改动",properties:["openDirectory"]});
    if (selected.canceled || !selected.filePaths[0]) return {kind:"cancelled"};
    source=selected.filePaths[0];
  }
  const before=inspectProjectIdentity(source);
  const choice=await dialog.showMessageBox(win,{
    message:"创建独立工程副本？",type:"question",
    detail:"仅支持当前 v4 格式，含数据库、media 和 vfr。外部技能、账号和未入库的远程回执不随副本转移。将新建目录，不覆盖或自动切换。",
    buttons:["取消","选择保存位置"],defaultId:0,cancelId:0
  });
  if (choice.response!==1) return {kind:"cancelled"};
  const target=await dialog.showOpenDialog(win,{title:"选择副本保存位置",properties:["openDirectory","createDirectory"]});
  if (target.canceled || !target.filePaths[0]) return {kind:"cancelled"};
  const now=inspectProjectIdentity(source);
  if (now.instance!==before.instance || now.revision!==before.revision ||
    (request.kind==="backupProject" && (requireInstance()!==now.instance || now.projectId!==request.projectId || now.revision!==request.revision)))
    throw Error("工程已变更，请重新选择。");
  return {kind:"projectCopy",...await copyProject(source,target.filePaths[0],now)};
}
export async function importDialog(win:BrowserWindow,request:Extract<DesktopRequest,{kind:"importAssetBundle"}>,previewRoot:string,send:Send):Promise<WorkerResponse> {
  const selected = await dialog.showOpenDialog(win, { title: "选择要导入的跨工程共享资产包目录", properties: ["openDirectory"] });
  if (selected.canceled || !selected.filePaths[0]) return { kind: "cancelled" };
  const directory = selected.filePaths[0];
  const file = join(directory,"manifest.json");
  if (!(await lstat(directory)).isDirectory() || !(await lstat(file)).isFile() ||
      !(await lstat(join(directory,"files"))).isDirectory()) throw Error("共享包不可使用链接。");
  const bytes = await readFile(file);
  const manifest = JSON.parse(bytes.toString("utf8")) as import("./asset-bundle").SharedAssetBundleManifest;
  const current = await send({kind:"snapshot"});
  if (current.kind !== "project" || current.snapshot.project.id !== request.projectId ||
      current.snapshot.revision !== request.revision || manifest.schema !== "aivora-shared-asset-bundle-v1")
    throw Error("目标工程或共享包已变更。");
  const names = new Set(current.snapshot.assets.map(a=>a.name.toLowerCase()));
  const conflicts = manifest.references.filter(r=>names.has(r.originalName.toLowerCase())).map(r=>r.originalName);
  const same = current.snapshot.film.outline?.entities.some(e=>e.kind===manifest.entity.kind && e.name===manifest.entity.name);
  const answer = await dialog.showMessageBox(win,{
    type:"question",message:"确认跨工程导入 "+manifest.entity.name+"？",
    detail:[same?"将复用同名实体和同名版本。":"将新增实体并更新提纲。",
      "同名素材保留原文件："+(conflicts.join("、")||"无"),
      "输入参考图 "+manifest.references.length+" 张，其中按来源采用 "+manifest.references.filter(r=>r.adopted).length+" 张，可能改变当前选用。"].join("\n"),
    buttons:["取消","确认导入"],defaultId:0,cancelId:0
  });
  if (answer.response!==1) return {kind:"cancelled"};
  const staged = await mkdtemp(join(previewRoot,"bundle-"));
  try {
    await mkdir(join(staged,"files"));
    await writeFile(join(staged,"manifest.json"),bytes,{flag:"wx"});
    for (const ref of manifest.references) {
      if (!/^ref-[1-9][0-9]*-[0-9a-f]{12}[.][a-z0-9]+$/i.test(ref.fileName)) throw Error("共享包路径无效。");
      const path = join(directory,"files",ref.fileName);
      const info = await lstat(path);
      if (!info.isFile() || info.nlink!==1) throw Error("共享文件不可为链接。");
      await writeFile(join(staged,"files",ref.fileName),await readFile(path),{flag:"wx"});
    }
    return await send({...request,sourcePath:staged});
  } finally { await rm(staged,{recursive:true,force:true}).catch(()=>{}); }

}

