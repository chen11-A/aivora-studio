import { app, dialog, safeStorage, type BrowserWindow } from "electron";
import { join } from "node:path";
import { importConnection, type ImportOrigin } from "./import-connection";
import type { ProviderSettingsStore } from "./provider-settings";

export async function importSettingsDialog(win:BrowserWindow,providers:ProviderSettingsStore,origin:ImportOrigin,isolated:boolean) {
  const status=await providers.request({kind:"providerSettings"});
  const store=providers.runtimeStore;
  if(!status.secureStorage||!store)throw Error("系统密钥库不可用。");
  if(!["v3-openai","v3-google","file-openai"].includes(origin))throw Error("不支持此来源。");
  const provider=origin==="v3-google"?"google":"openai";
  if(status.accounts.some(a=>a.scope.provider===provider))throw Error("已存在此服务商，不覆盖已有连接。");
  let path:string;
  if(origin==="file-openai") {
    const file=await dialog.showOpenDialog(win,{title:"选择 OpenAI 项目密钥文件，仅保存到本机系统密钥库",properties:["openFile"],filters:[{name:"UTF-8 项目密钥",extensions:["txt"]}]});
    if(file.canceled||file.filePaths.length!==1)return status;
    path=file.filePaths[0]!;
  } else {
    if(isolated)throw Error("隔离配置不能读取正式账户。");
    const decision=await dialog.showMessageBox(win,{title:"从 AIVORA 旧版迁移",type:"question",
      message:provider==="google"?"迁移官方 Google Gemini 视频连接？":"迁移官方 OpenAI 项目连接？",
      detail:"在本机系统密钥库中保存一份。原连接不变，不复制会员、账本或授权。模型另行选择，当前不联网。",
      buttons:["取消","迁移到 v4"],cancelId:0,defaultId:0});
    if(decision.response!==1)return status;
    path=join(app.getPath("appData"),"aivora-studio","app-data","global.db");
  }
  importConnection(store,safeStorage,origin,path);
  return providers.request({kind:"providerSettings"});
}
