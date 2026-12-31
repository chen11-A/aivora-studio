import {createHash,generateKeyPairSync} from "node:crypto";
import * as fs from "node:fs";
import {chmodSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it} from "vitest";
import {assertProtectedOperatorRuntime,operatorLaunchEnabled,readProtectedOperatorTrust} from "./operator-trust";
it("operator launch does not authorize, unsafe platforms/profile and ordinary writable/symlink trust config refuse",()=>{
 expect(operatorLaunchEnabled("win32",["--operator-review-one-shot"],undefined,1000)).toBe(false);
 expect(operatorLaunchEnabled("linux",["--operator-review-one-shot"],"/other",1000)).toBe(false);
 expect(operatorLaunchEnabled("linux",["--operator-review-one-shot"],undefined,0)).toBe(false);
 expect(operatorLaunchEnabled("linux",[],undefined,1000)).toBe(false);
 expect(operatorLaunchEnabled("linux",["--operator-review-one-shot"],undefined,1000,{NODE_TLS_REJECT_UNAUTHORIZED:"0"})).toBe(false);
 expect(operatorLaunchEnabled("linux",["--operator-review-one-shot","--inspect"],undefined,1000)).toBe(false);
 expect(operatorLaunchEnabled("linux",["--operator-review-one-shot"],undefined,1000,{NODE_OPTIONS:"--require=x"})).toBe(false);
 expect(operatorLaunchEnabled("linux",["--operator-review-one-shot"],undefined,1000)).toBe(true);
 if(process.platform!=="linux"||!process.getuid)return;
 const root=mkdtempSync(join(tmpdir(),"aivora-trust-test-")),parent=join(root,"protected"),path=join(parent,"trust.json"),uid=process.getuid(),now=Date.now();
 try{
  mkdirSync(parent,{mode:0o700});const pair=generateKeyPairSync("ed25519");
  const trust={version:1,operatorId:"fixture",publicKeyPem:pair.publicKey.export({format:"pem",type:"spki"}).toString(),organizationId:"org-fixture",projectId:"proj_fixture",applicationSha256:"1".repeat(64),
   model:{id:"fixture-2026-04-01",version:"fixture-2026-04-01",fixedSnapshot:true,sourceUrl:"https://developers.openai.com/api/docs/models/fixture",checkedAt:now-10,expiresAt:now+10000,
    contextTokens:100000,maximumOutputTokens:30000,inputMicrosPerMillion:1000000,outputMicrosPerMillion:5000000}};
  writeFileSync(path,JSON.stringify(trust),{mode:0o600});expect(readProtectedOperatorTrust(path,uid,now)).toEqual(trust);
  writeFileSync(path,JSON.stringify({...trust,model:{...trust.model,id:"fixture",version:"fixture"}}));expect(()=>readProtectedOperatorTrust(path,uid,now)).toThrow();
  writeFileSync(path,JSON.stringify({...trust,model:{...trust.model,version:"fixture-2026-04-02"}}));expect(()=>readProtectedOperatorTrust(path,uid,now)).toThrow();writeFileSync(path,JSON.stringify(trust));
  expect(()=>readProtectedOperatorTrust(path,uid+1,now)).toThrow();chmodSync(path,0o666);expect(()=>readProtectedOperatorTrust(path,uid,now)).toThrow();chmodSync(path,0o600);
  chmodSync(parent,0o777);expect(()=>readProtectedOperatorTrust(path,uid,now)).toThrow();chmodSync(parent,0o700);
  symlinkSync(path,join(parent,"symlink.json"));expect(()=>readProtectedOperatorTrust(join(parent,"symlink.json"),uid,now)).toThrow();
  symlinkSync(parent,join(root,"linked-dir"));expect(()=>readProtectedOperatorTrust(join(root,"linked-dir","trust.json"),uid,now)).toThrow();
  const install=join(root,"install"),resources=join(install,"resources"),exec=join(install,"aivora"),archive=join(resources,"app.asar");
  mkdirSync(install,{mode:0o700});mkdirSync(resources,{mode:0o700});writeFileSync(exec,"fixture-executable",{mode:0o700});writeFileSync(archive,"exact fixture archive",{mode:0o600});
  const runtimeTrust={...trust,applicationSha256:createHash("sha256").update("exact fixture archive").digest("hex")} as ReturnType<typeof readProtectedOperatorTrust>;
  expect(()=>assertProtectedOperatorRuntime(runtimeTrust,true,exec,archive,resources,fs,uid,root)).not.toThrow();
  expect(()=>assertProtectedOperatorRuntime(runtimeTrust,false,exec,archive,resources,fs,uid,root)).toThrow();
  if(uid!==0)expect(()=>assertProtectedOperatorRuntime(runtimeTrust,true,exec,archive,resources)).toThrow();
  chmodSync(install,0o777);expect(()=>assertProtectedOperatorRuntime(runtimeTrust,true,exec,archive,resources,fs,uid,root)).toThrow();chmodSync(install,0o700);
  writeFileSync(archive,"replaced archive");expect(()=>assertProtectedOperatorRuntime(runtimeTrust,true,exec,archive,resources,fs,uid,root)).toThrow();
  chmodSync(root,0o777);expect(()=>readProtectedOperatorTrust(path,uid,now,root)).toThrow();chmodSync(root,0o700);

 }finally{rmSync(root,{force:true,recursive:true});}
});
