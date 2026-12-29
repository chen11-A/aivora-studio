import type { ProviderAccountScope, ProviderModelListing } from "../providers";
export const modelTasks = ["director", "image", "video", "voice", "speech-alignment", "vision"] as const;
export type ModelTask = typeof modelTasks[number];
export function isModelTask(task: unknown): task is ModelTask {
 return modelTasks.some(value => value === task);
}
/** Implemented adapter families only. Directory membership does NOT attest per-model capability or funding. */
export function hasProviderTaskAdapter(provider: unknown, task: unknown): boolean {
 if(!isModelTask(task))return false;
 return provider==="google" ? ["director","image","video","voice","speech-alignment"].includes(task) :
   provider==="openai" && ["director","image","vision"].includes(task);
}
export type AccountView = { scope:ProviderAccountScope;label:string;models:readonly ProviderModelListing[];checkedAt?:number };
export type RouteView = {task:ModelTask;accountId:string;credentialRevision:string;modelId:string};
export function listedRouteChoices(accounts: readonly AccountView[], task: ModelTask) {
 return accounts.filter(account=>hasProviderTaskAdapter(account.scope.provider,task)).flatMap(account=>
   account.models.filter(model=>model.status==="listed-only").map(model=>({account,model})));
}
/** Existing saved drafts are visible, never silently removed because the implementation or listing changed. */
export function routeDraftReason(accounts: readonly AccountView[], route: RouteView): string | null {
 const account=accounts.find(entry=>entry.scope.accountId===route.accountId);
 if(!account)return "原账户不存在";
 if(!hasProviderTaskAdapter(account.scope.provider,route.task))return "此供应商尚无该任务适配器";
 if(account.scope.credentialRevision!==route.credentialRevision)return "账户修订已变化";
 if(!account.models.some(model=>model.status==="listed-only"&&model.id===route.modelId))return "当前目录中未列出原模型";
 return null;
}
export type ProviderSettingsView = { secureStorage:boolean; accounts:AccountView[];routes:RouteView[];canDispatch:false };
export type ProviderSettingsRequest =
 | {kind:"providerSettings"}
 | {kind:"saveProviderAccount";provider:ProviderAccountScope["provider"];label:string;apiKey:string;remoteProjectId?:string}
 | {kind:"discoverProviderModels";accountId:string}
 | {kind:"chooseProviderRoute";task:ModelTask;accountId:string;modelId:string}
 | {kind:"clearProviderRoute";task:ModelTask}
 | {kind:"removeProviderAccount";accountId:string};
