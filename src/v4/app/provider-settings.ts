import { safeStorage } from "electron";
import { readFile, writeFile, rename, mkdir, unlink } from "node:fs/promises";
import {dirname} from "node:path";
import { randomUUID } from "node:crypto";
import type {OperatorTrust} from "../providers/operator-promo";
import { discoverModels } from "../providers";
import {hasProviderTaskAdapter,isModelTask,listedRouteChoices,type AccountView,type ProviderSettingsRequest,type ProviderSettingsView,type RouteView} from "./provider-settings-contract";

type Stored = {version:1;accounts:(AccountView&{keyCipher:string})[];routes:RouteView[]};
function secureStorage():boolean {
 return safeStorage.isEncryptionAvailable() && (process.platform!=="linux"||["gnome_libsecret","kwallet","kwallet5","kwallet6"].includes(safeStorage.getSelectedStorageBackend()));
}
export class ProviderSettingsStore {
 private queue:Promise<unknown>=Promise.resolve();
 constructor(private readonly path:string){}
 private async load():Promise<Stored>{
  try{
   const record=JSON.parse(await readFile(this.path,"utf8")) as Stored;
   if(record.version!==1||!Array.isArray(record.accounts)||!Array.isArray(record.routes))throw new Error("模型设置格式不支持");
   return record;
  }catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return {version:1,accounts:[],routes:[]};throw e;}
 }
 private async save(state:Stored):Promise<void>{
  await mkdir(dirname(this.path),{recursive:true});
  const temp=this.path+"."+randomUUID()+".tmp";
  try{await writeFile(temp,JSON.stringify(state),{mode:0o600,flag:"wx"});await rename(temp,this.path);}
  finally{await unlink(temp).catch(()=>{});}
 }
 private view(state:Stored):ProviderSettingsView{
  return {secureStorage:secureStorage(),accounts:state.accounts.map(({scope,label,models,checkedAt})=>({scope,label,models,checkedAt})),routes:state.routes,canDispatch:false};
 }
 request(request:ProviderSettingsRequest):Promise<ProviderSettingsView>{
  const operation=this.queue.catch(()=>{}).then(()=>this.execute(request));
  this.queue=operation;
  return operation;
 }
 /** Private main-only credential lookup for the one reviewed director route.
  * Never returned by the public settings view or renderer IPC. */
 operatorCredential(trust:OperatorTrust){
  const operation=this.queue.catch(()=>{}).then(async()=>{
   const state=await this.load(),route=state.routes.find(r=>r.task==="director");
   const account=state.accounts.find(a=>a.scope.accountId===route?.accountId);
   if(!secureStorage()||!account||!route||account.scope.provider!=="openai"||
      account.scope.remoteProjectId!==trust.projectId||account.scope.credentialRevision!==route.credentialRevision||
      route.modelId!==trust.model.id)throw Error("当前导演账户不是独立操作员批准项目/模型，或系统密钥库不可用。");
   const secret=safeStorage.decryptString(Buffer.from(account.keyCipher,"base64"));
   if(!secret.trim())throw Error("当前批准账户没有真实密钥。");
   return {accountId:account.scope.accountId,credentialRevision:account.scope.credentialRevision,secret};
  });
  this.queue=operation;return operation;
 }
 private async execute(request:ProviderSettingsRequest):Promise<ProviderSettingsView>{
  const state=await this.load();
  if(request.kind==="providerSettings")return this.view(state);
  if(request.kind==="saveProviderAccount"){
   if(!secureStorage())throw new Error("系统密钥库不可用，未保存 API 密钥。不会使用明文存储。");
   if(!["google","openai"].includes(request.provider)||typeof request.label!=="string"||!request.label.trim()||typeof request.apiKey!=="string"||!request.apiKey.trim())throw new Error("请填写账户名称和 API 密钥。");
   if(request.provider==="openai"&&!request.remoteProjectId?.trim())throw new Error("OpenAI 官方目录查询需填写项目 ID。");
   const account={scope:{provider:request.provider,accountId:randomUUID(),credentialRevision:randomUUID(),billingScope:"unverified",remoteProjectId:request.remoteProjectId?.trim()||"unverified"},label:request.label.trim(),models:[],keyCipher:safeStorage.encryptString(request.apiKey.trim()).toString("base64")};
   state.accounts.push(account);await this.save(state);return this.view(state);
  }
  if(request.kind==="clearProviderRoute"){if(!isModelTask(request.task))throw new Error("任务类型无效");state.routes=state.routes.filter(item=>item.task!==request.task);await this.save(state);return this.view(state);}
  const account=state.accounts.find(item=>item.scope.accountId===request.accountId);
  if(!account)throw new Error("模型账户不存在。");
  if(request.kind==="removeProviderAccount"){
   state.accounts=state.accounts.filter(item=>item!==account);state.routes=state.routes.filter(route=>route.accountId!==account.scope.accountId);
   await this.save(state);
  }else if(request.kind==="discoverProviderModels"){
   if(!secureStorage())throw new Error("系统密钥库不可用，未访问服务。");
   const result=await discoverModels(account.scope,{
    resolveCredential:scope=>scope.accountId===account.scope.accountId&&scope.credentialRevision===account.scope.credentialRevision?safeStorage.decryptString(Buffer.from(account.keyCipher,"base64")):null,
    currentAccount:()=>account.scope,
    transport:(url,init)=>fetch(url,{...init,redirect:"error"}),timeoutMs:20000,
   });
   account.models=result.models;account.checkedAt=result.checkedAt;await this.save(state);
  }else if(request.kind==="chooseProviderRoute"){
   if(!isModelTask(request.task)||!hasProviderTaskAdapter(account.scope.provider,request.task))throw new Error("此供应商尚无该任务适配器。");
   if(!listedRouteChoices([account],request.task).some(choice=>choice.model.id===request.modelId))throw new Error("请先发现此账户的官方模型列表。");
   state.routes=state.routes.filter(route=>route.task!==request.task);
   state.routes.push({task:request.task,accountId:account.scope.accountId,credentialRevision:account.scope.credentialRevision,modelId:request.modelId});
   await this.save(state);
  }else throw new Error("未知模型设置操作。");
  return this.view(state);
 }
}
