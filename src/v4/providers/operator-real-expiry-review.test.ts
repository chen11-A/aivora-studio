import {generateKeyPairSync,randomUUID,sign} from "node:crypto";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it} from "vitest";
import {canonicalJson} from "../core/json";
import {DispatchLedger,prepareOpenAiRequest,executeOpenAiText,type ModelCapability} from ".";
import {digest} from "./contracts";
import {makeOperatorChallenge,operatorEvidence,type OperatorTrust} from "./operator-promo";
it("actual SQLite reservation contention expires signed operator proof before POST; hold ledger and never send",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"aivora-expiry-review-")),path=join(dir,"ledger.sqlite"),ledger=new DispatchLedger(path);
 const lock=spawn(process.execPath,["-e",'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.argv[1]);db.exec("BEGIN IMMEDIATE");console.log("LOCKED");process.stdin.once("data",()=>setTimeout(()=>{db.exec("COMMIT");db.close();},2200))',path]);
 try{
  await once(lock.stdout,"data");
  const now=Date.now(),key=generateKeyPairSync("ed25519"),trust:OperatorTrust={version:1,operatorId:"fixture",publicKeyPem:key.publicKey.export({format:"pem",type:"spki"}).toString(),organizationId:"org-fixture",projectId:"proj_fixture",applicationSha256:"1".repeat(64),model:{id:"fixture-2026-04-01",version:"fixture-2026-04-01",fixedSnapshot:true,sourceUrl:"https://developers.openai.com/api/docs/models/fixture",checkedAt:now-100,expiresAt:now+100000,contextTokens:10000,maximumOutputTokens:100,inputMicrosPerMillion:1000000,outputMicrosPerMillion:5000000}};
  const cap:ModelCapability={scope:{provider:"openai",apiVersion:"v1",organizationId:trust.organizationId,remoteProjectId:trust.projectId,billingScope:"openai:"+trust.organizationId,accountId:"fixture",credentialRevision:"fixture",model:trust.model.id,modelVersion:trust.model.version,operatorPromoOnly:true},task:"director",sourceUrl:trust.model.sourceUrl,checkedAt:now,expiresAt:now+100000,status:"verified"};
  const target={projectId:"p",targetId:"t",revision:"r"},request=prepareOpenAiRequest(cap,target,"attempt",{task:"director",prompt:"text",maxOutputTokens:32,schema:{type:"object",additionalProperties:false,properties:{},required:[]}},now);
  const c=makeOperatorChallenge(trust,randomUUID(),cap.scope,{projectId:"p",revision:1,requestId:request.id,preparationId:randomUUID(),bodySha256:digest(request.body),maxOutputTokens:32},now);
  const s={challenge:c,operatorId:trust.operatorId,checkedAt:now,expiresAt:now+1000,source:"official-openai-platform-human-review",billingOverviewUrl:"https://platform.openai.com/settings/organization/billing/overview",creditGrantsUrl:"https://platform.openai.com/settings/organization/billing/credit-grants",projectKeysUrl:"https://platform.openai.com/api-keys",grantBalanceMicrosUsd:1000000,grantExpiresAt:now+86400000,keyExpiresAt:null,keyTrackingId:"key_fixture",projectCredentialVerified:true,purchasedCreditsMicrosUsd:0,walletMicrosUsd:0,paidPlan:false,paymentMethod:false,autoRecharge:false,outstandingDebt:false,otherConcurrentRequests:false,exclusiveBillingWindow:true};
  const proof=operatorEvidence(trust,c,{statement:s,signature:sign(null,Buffer.from(canonicalJson(s)),key.privateKey).toString("base64")},request,c.preparationId,Date.now());
  const sent:number[]=[];lock.stdin.end("release after hold");
  await expect(executeOpenAiText(request,{ledger,currentTarget:()=>target,currentCapability:()=>cap,approval:{requestId:request.id,maxMicrosUsd:proof.boundMicrosUsd,expiresAt:proof.expiresAt},verifyOperatorPromoOnly:()=>proof,resolveCredential:()=>"synthetic",timeoutMs:1000,transport:async()=>{sent.push(Date.now());return Response.json({id:"fixture",model:cap.scope.modelVersion,service_tier:"default",status:"completed",output:[{type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:"{}"}]}]},{headers:{"openai-organization":trust.organizationId}});}},x=>x)).rejects.toThrow("账本保留后已失效");
  expect(sent).toHaveLength(0);expect(Date.now()).toBeGreaterThan(proof.expiresAt);
  expect(ledger.find(request.id)).toMatchObject({state:"uncertain",response_id:null,funding_kind:"operator-verified-openai-promo-only"});
  console.log(JSON.stringify({actualSQLiteWriterLock:true,proofExpiresAt:proof.expiresAt,checkedAfterExpiry:Date.now(),syntheticPosts:0,ledger:ledger.find(request.id)?.state,realProviderCalls:0}));
 }finally{if(lock.exitCode===null&&lock.signalCode===null){const ended=once(lock,"exit");lock.kill();await ended;}ledger.close();rmSync(dir,{recursive:true,force:true});}
},30000);
