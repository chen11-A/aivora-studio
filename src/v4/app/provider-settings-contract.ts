import type { ProviderAccountScope, ProviderModelListing } from "../providers";
export type ModelTask = "director" | "image" | "video" | "voice" | "speech-alignment";
export type AccountView = { scope:ProviderAccountScope;label:string;models:readonly ProviderModelListing[];checkedAt?:number };
export type RouteView = {task:ModelTask;accountId:string;credentialRevision:string;modelId:string};
export type ProviderSettingsView = { secureStorage:boolean; accounts:AccountView[];routes:RouteView[];canDispatch:false };
export type ProviderSettingsRequest =
 | {kind:"providerSettings"}
 | {kind:"saveProviderAccount";provider:ProviderAccountScope["provider"];label:string;apiKey:string;remoteProjectId?:string}
 | {kind:"discoverProviderModels";accountId:string}
 | {kind:"chooseProviderRoute";task:ModelTask;accountId:string;modelId:string}
 | {kind:"clearProviderRoute";task:ModelTask}
 | {kind:"removeProviderAccount";accountId:string};
