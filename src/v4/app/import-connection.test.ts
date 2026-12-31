import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync,rmSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { RuntimeStore } from "../providers/runtime-store";
import { projectHeaders, KEY_PROJECT } from "../providers/project-header";
import { listedRouteChoices } from "./provider-settings-contract";
import { importConnection } from "./import-connection";

let root:string,store:RuntimeStore;
const vault={isEncryptionAvailable:()=>true,
  encryptString:(value:string)=>Buffer.from(value.split("").reverse().join("")),
  decryptString:(value:Buffer)=>value.toString().split("").reverse().join("")};
const testKey="sk-proj-"+"testing".repeat(5);
const endpoint="https://generativelanguage.googleapis.com";
beforeEach(()=>{root=mkdtempSync(join(tmpdir(),"v4-import-test-"));store=new RuntimeStore(join(root,"v4.db"));});
afterEach(()=>{store.close();rmSync(root,{recursive:true,force:true});});
function legacy(hosts:string[]){
 const p=join(root,"legacy.db"),db=new DatabaseSync(p);
 db.exec("CREATE TABLE provider_configs(protocol TEXT,purpose TEXT,enabled INTEGER,base_url TEXT,secret_cipher_b64 TEXT)");
 for(const host of hosts)db.prepare("INSERT INTO provider_configs VALUES('gemini-official','video-only',1,?,?)").run(host,vault.encryptString("value-for-test").toString("base64"));
 db.close();return p;
}
it("imports only a project-scoped file, leaving grant policy and all routes untouched",()=>{
 const p=join(root,"connection.txt");
 writeFileSync(p,'\uFEFFOPENAI_API_KEY="'+testKey+'"\r\n');
 importConnection(store,vault,"file-openai",p);
 const a=store.listAccounts()[0]!;
 expect(a.scope.remoteProjectId).toBe(KEY_PROJECT);
 expect(a.fundingTier).toBe("tier3_unverified");
 expect(a.keyCipher).not.toContain(testKey);
 expect(store.listRoutes()).toEqual([]);
 expect(store.getPolicy().grantOnlyMode).toBe(true);
 expect(projectHeaders(KEY_PROJECT,testKey)).toEqual({});
 expect(projectHeaders("proj_fixture",testKey)).toEqual({"OpenAI-Project":"proj_fixture"});
 expect(()=>projectHeaders(KEY_PROJECT,testKey,"org-other")).toThrow();
 expect(()=>importConnection(store,vault,"file-openai",p)).toThrow(/未覆盖/);
 expect(store.listAccounts()).toHaveLength(1);
});
it("chooses only one service in an explicit combined file, preserving the other connection",()=>{
 const p=join(root,"pair.txt"),google="AIza"+"fixture".repeat(5);
 writeFileSync(p,"\uFEFF"+testKey+"\r\n\r\n\n"+google);
 importConnection(store,vault,"file-pair-openai",p);
 const first=store.listAccounts()[0]!;
 expect(store.listAccounts()).toHaveLength(1);
 expect(vault.decryptString(Buffer.from(first.keyCipher,"base64"))).toBe(testKey);
 writeFileSync(p,google+"\n\nOPENAI_API_KEY="+testKey+"unused");
 importConnection(store,vault,"file-pair-google",p);
 const second=store.listAccounts().find(a=>a.scope.provider==="google")!;
 expect(second.videoOnly).toBe(true);
 expect(vault.decryptString(Buffer.from(second.keyCipher,"base64"))).toBe(google);
 expect(store.findAccount(first.scope.accountId)).toEqual(first);
 expect(store.listRoutes()).toEqual([]);
 expect(store.getPolicy().grantOnlyMode).toBe(true);
});
it("rejects extra, duplicate, swapped and unrecognized rows atomically",()=>{
 const p=join(root,"invalid.txt"),google="AIza"+"fixture".repeat(5);
 for(const text of [google,testKey+"\n"+testKey,google+"\n"+google,testKey+"\nextra\n"+google,"OPENAI_API_KEY="+google+"\n"+testKey]){
   writeFileSync(p,text);
   expect(()=>importConnection(store,vault,"file-pair-google",p)).toThrow(/未导入/);
 }
 expect(store.listAccounts()).toHaveLength(0);
});
it("refuses mixed files, non-project keys, unavailable storage and provider errors without echoing input",()=>{
 const p=join(root,"connection.txt");
 for(const value of [testKey+'\nmore','OPENAI_API_KEY=other','sk-'+'x'.repeat(100),'x'.repeat(4100)]) {
   writeFileSync(p,value);expect(()=>importConnection(store,vault,"file-openai",p)).toThrow(/未导入/);
 }
 writeFileSync(p,testKey);
 expect(()=>importConnection(store,{...vault,isEncryptionAvailable:()=>false},"file-openai",p)).toThrow(/不可用/);
 expect(()=>importConnection(store,{...vault,encryptString:()=>{throw Error(testKey);}},"file-openai",p)).toThrow(/^未导入。请核对项目密钥格式或系统密钥库。$/);
 expect(store.listAccounts()).toHaveLength(0);
});
it.each([[endpoint+".invalid"],[endpoint,endpoint],[]] as string[][])("rejects ambiguous or unrelated profiles %#",(...hosts)=>{
 expect(()=>importConnection(store,vault,"v3-google",legacy(hosts))).toThrow(/未导入/);
 expect(store.listAccounts()).toHaveLength(0);
});
it("keeps video-only routing after restart and disallows a nonvideo selection",()=>{
 importConnection(store,vault,"v3-google",legacy([endpoint]));
 store.close();store=new RuntimeStore(join(root,"v4.db"));
 const a=store.listAccounts()[0]!;
 expect(a.videoOnly).toBe(true);
 const view={...a,models:[{id:"gemini-omni-1.2-flash",version:null,methods:[],status:"listed-only" as const}]};
 expect(listedRouteChoices([view],"image")).toHaveLength(0);
 expect(listedRouteChoices([view],"video")).toHaveLength(1);
 expect(()=>store.setRoute({...a.scope,task:"director",modelId:"test"})).toThrow(/仅允许视频/);
});

it("reports vault isolation separately, omits provider errors and leaves no account",()=>{
 const old=legacy([endpoint]);
 expect(()=>importConnection(store,{...vault,decryptString:()=>{throw Error(testKey);}},"v3-google",old))
    .toThrow(/^未导入。已找到唯一旧连接，但 v4 本机密钥库无法读取旧版加密内容。请使用原始 API 文件或手动录入，旧连接保留。$/);
 expect(store.listAccounts()).toHaveLength(0);
});
it("accepts a dedicated Google file for video only and refuses mixed or swapped scopes",()=>{
 const path=join(root,"video.txt"),sample="GEMINI_API_KEY=AIza"+"test".repeat(9);
 writeFileSync(path,testKey);
 expect(()=>importConnection(store,vault,"file-google",path)).toThrow(/未导入/);
 writeFileSync(path,sample+"\n"+testKey);
 expect(()=>importConnection(store,vault,"file-google",path)).toThrow(/未导入/);
 writeFileSync(path,sample);
 expect(()=>importConnection(store,vault,"file-openai",path)).toThrow(/未导入/);
 expect(store.listAccounts()).toHaveLength(0);
 importConnection(store,vault,"file-google",path);
 const a=store.listAccounts()[0]!;
 expect(a.videoOnly).toBe(true);
 expect(a.scope.provider).toBe("google");
 expect(a.fundingTier).toBe("tier3_unverified");
 expect(store.listRoutes()).toHaveLength(0);
 expect(()=>importConnection(store,vault,"file-google",path)).toThrow(/未覆盖/);
});
