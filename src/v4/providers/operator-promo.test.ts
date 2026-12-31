import {expect,it} from "vitest";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DispatchLedger} from "./ledger";
import {fundingReason,requestId,type PreparedRequest,type FundingEvidence} from "./contracts";
it("plain fake operator funding, even if fields look structurally plausible, is not an independently signed proof or ledger permission",()=>{
 const scope={provider:"openai" as const,apiVersion:"v1" as const,organizationId:"org-fixture",remoteProjectId:"proj_fixture",accountId:"fixture",credentialRevision:"1",billingScope:"openai:org-fixture",model:"fixture",modelVersion:"fixture"};
 const fields={task:"director" as const,scope,target:{projectId:"p",targetId:"t",revision:"s"},attemptId:"1",body:"{}"};
 const request:PreparedRequest={...fields,id:requestId(fields)};
 const forged={funding:"operator-verified-openai-promo-only",requestId:request.id,billingScope:scope.billingScope,proofId:"fake",availableMicrosUsd:1000,boundMicrosUsd:1,expiresAt:5000} as FundingEvidence;
 expect(fundingReason(request,{requestId:request.id,maxMicrosUsd:20,expiresAt:5000},forged,1)).toContain("无法证明");
 const dir=mkdtempSync(join(tmpdir(),"aivora-operator-proof-")),ledger=new DispatchLedger(join(dir,"ledger.sqlite"));
 try{expect(()=>ledger.reserve(request,forged)).toThrow();expect(ledger.find(request.id)).toBeUndefined();}
 finally{ledger.close();rmSync(dir,{force:true,recursive:true});}
});

it("independent offline signing utility canonicalizes its supplied facts, never overwrites its signed record",async()=>{
 const {generateKeyPairSync,verify}=await import("node:crypto");
 const {writeFileSync,readFileSync}=await import("node:fs");
 const {spawnSync}=await import("node:child_process");
 const {resolve}=await import("node:path");
 const {canonicalJson}=await import("../core/json");
 const dir=mkdtempSync(join(tmpdir(),"aivora-signer-fixture-"));
 try{
  const key=generateKeyPairSync("ed25519"),privateFile=join(dir,"synthetic-only.pem"),statementFile=join(dir,"statement.json"),output=join(dir,"signed.json");
  writeFileSync(privateFile,key.privateKey.export({format:"pem",type:"pkcs8"}),{mode:0o600});
  const statement={source:"official-openai-platform-human-review",challenge:{z:"fixture",a:[{b:1,a:2}]},operatorId:"synthetic"};
  writeFileSync(statementFile,JSON.stringify(statement));
  const run=()=>spawnSync(process.execPath,[resolve("scripts/v4-sign-operator-statement.mjs"),statementFile,privateFile,output],{encoding:"utf8"});
  expect(run().status).toBe(0);
  const saved=readFileSync(output,"utf8"),parsed=JSON.parse(saved);
  expect(parsed.statement).toEqual(statement);expect(verify(null,Buffer.from(canonicalJson(statement)),key.publicKey,Buffer.from(parsed.signature,"base64"))).toBe(true);
  expect(run().status).not.toBe(0);expect(readFileSync(output,"utf8")).toBe(saved);
 }finally{rmSync(dir,{force:true,recursive:true});}
});

it("operator Responses body fixes standard pricing; rehashed nonstandard tiers reject before transport",async()=>{
 const {prepareOpenAiRequest,executeOpenAiText}=await import("./openai");
 const scope={provider:"openai" as const,apiVersion:"v1" as const,operatorPromoOnly:true as const,organizationId:"org-fixture",remoteProjectId:"proj_fixture",accountId:"fixture",credentialRevision:"1",billingScope:"openai:org-fixture",model:"fixture-2026-04-01",modelVersion:"fixture-2026-04-01"};
 const cap={scope,task:"director" as const,status:"verified" as const,checkedAt:0,expiresAt:1000,sourceUrl:"https://developers.openai.com/api/docs/models/fixture"};
 const target={projectId:"p",targetId:"t",revision:"source"};
 const request=prepareOpenAiRequest(cap,target,"attempt",{task:"director",prompt:"test",maxOutputTokens:32,schema:{type:"object",additionalProperties:false,properties:{},required:[]}},1);
 expect(JSON.parse(request.body).service_tier).toBe("default");
 expect(()=>prepareOpenAiRequest({...cap,scope:{...scope,model:"fixture",modelVersion:"fixture"}},target,"attempt",{task:"director",prompt:"test",maxOutputTokens:32,schema:{type:"object",additionalProperties:false}},1)).toThrow();
 const dir=mkdtempSync(join(tmpdir(),"aivora-operator-tier-")),ledger=new DispatchLedger(join(dir,"ledger.sqlite"));let posted=0;
 try{
  for(const service_tier of [undefined,"priority","auto","flex","ultrafast"]){
   const base={task:request.task,scope:request.scope,target:request.target,attemptId:request.attemptId};
   const wrong={...base,body:JSON.stringify({...JSON.parse(request.body),service_tier})};
   await expect(executeOpenAiText({...wrong,id:requestId(wrong)},{ledger,currentCapability:()=>cap,currentTarget:()=>target,approval:null,
    resolveCredential:()=>{throw Error("no credential");},transport:async()=>{posted++;throw Error("no POST");},timeoutMs:100,now:()=>1},x=>x)).rejects.toThrow("标准服务档位");
  }
  const oldProof={requestId:request.id,billingScope:request.scope.billingScope,proofId:"old-synthetic-proof",availableMicrosUsd:1000,boundMicrosUsd:1,expiresAt:5000,funding:"provider-enforced-credits-only" as const};
  await expect(executeOpenAiText(request,{ledger,currentCapability:()=>cap,currentTarget:()=>target,approval:{requestId:request.id,maxMicrosUsd:10,expiresAt:5000},verifyCreditOnly:()=>oldProof,
    resolveCredential:()=>{throw Error("no credential");},transport:async()=>{posted++;throw Error("no POST");},timeoutMs:100,now:()=>1},x=>x)).rejects.toThrow("无法证明");
  expect(()=>ledger.reserve(request,oldProof)).toThrow();
  expect(posted).toBe(0);expect(ledger.find(request.id)).toBeUndefined();
 }finally{ledger.close();rmSync(dir,{force:true,recursive:true});}
});
