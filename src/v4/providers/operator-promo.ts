import {createHash,createPublicKey,randomUUID,verify} from "node:crypto";
import {z} from "zod";
import {canonicalJson} from "../core/json";
import type {PreparedRequest,ProviderScope} from "./contracts";

/** Independently signed HUMAN official-account review; not a provider certificate. */
const text=z.string().min(1).max(256),integer=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positive=integer.min(1),hash=z.string().regex(/^[0-9a-f]{64}$/);
const org=z.string().regex(/^org-[A-Za-z0-9_-]+$/),project=z.string().regex(/^proj_[A-Za-z0-9_-]+$/),model=z.string().regex(/^[A-Za-z0-9_.-]+$/);
const modelContract=z.object({id:model,version:model,fixedSnapshot:z.literal(true),sourceUrl:z.string().url(),checkedAt:integer,expiresAt:integer,
 contextTokens:positive,maximumOutputTokens:positive,inputMicrosPerMillion:positive,outputMicrosPerMillion:positive}).strict();
const trustSchema=z.object({version:z.literal(1),operatorId:text,publicKeyPem:z.string().min(50).max(2048),
 organizationId:org,projectId:project,applicationSha256:hash,model:modelContract}).strict();
export type OperatorTrust=z.infer<typeof trustSchema>;
const scopeSchema=z.object({provider:z.literal("openai"),apiVersion:z.literal("v1"),organizationId:org,operatorPromoOnly:z.literal(true),
 accountId:text,credentialRevision:text,billingScope:text,remoteProjectId:project,model,modelVersion:model}).strict();
const challengeSchema=z.object({version:z.literal(1),operatorId:text,sessionId:z.string().uuid(),nonce:z.string().uuid(),
 projectId:text,revision:integer,requestId:hash,preparationId:z.string().uuid(),bodySha256:hash,
 scope:scopeSchema,applicationSha256:hash,modelContract,maxOutputTokens:positive,boundMicrosUsd:positive,createdAt:integer,expiresAt:integer}).strict();
export type OperatorChallenge=z.infer<typeof challengeSchema>;
const platformUrl=z.string().url().max(512).refine(url=>{const u=new URL(url);return u.protocol==="https:"&&u.hostname==="platform.openai.com"&&!u.username&&!u.password;});
const statementSchema=z.object({challenge:challengeSchema,operatorId:text,checkedAt:integer,expiresAt:integer,
 source:z.literal("official-openai-platform-human-review"),billingOverviewUrl:platformUrl,creditGrantsUrl:platformUrl,projectKeysUrl:platformUrl,grantBalanceMicrosUsd:positive,grantExpiresAt:integer,
 keyExpiresAt:integer.nullable(),keyTrackingId:z.string().regex(/^key_[A-Za-z0-9_-]+$/),projectCredentialVerified:z.literal(true),
 purchasedCreditsMicrosUsd:z.literal(0),walletMicrosUsd:z.literal(0),paidPlan:z.literal(false),
 paymentMethod:z.literal(false),autoRecharge:z.literal(false),outstandingDebt:z.literal(false),
 otherConcurrentRequests:z.literal(false),exclusiveBillingWindow:z.literal(true)}).strict();
const signatureSchema=z.object({statement:statementSchema,signature:z.string().length(88)}).strict();
export type SignedOperatorStatement=z.infer<typeof signatureSchema>;
export const OPERATOR_TIMEOUT_MS=30_000;
const PREVIEW_TTL=5*60_000, PROOF_TTL=2*60_000;
const digest=(x:string)=>createHash("sha256").update(x).digest("hex");
const known=new WeakSet<object>();

/** Conservative documented dated snapshots only. The operator must still verify the exact official listing and prices. */
export function fixedOperatorModel(id:string,version:string){return id===version&&/-20[0-9]{2}-[0-9]{2}-[0-9]{2}$/.test(id);}
export function parseOperatorTrust(value:unknown,now:number):OperatorTrust{
 const trust=trustSchema.parse(value),url=new URL(trust.model.sourceUrl);
 if(!fixedOperatorModel(trust.model.id,trust.model.version)||createPublicKey(trust.publicKeyPem).asymmetricKeyType!=="ed25519"||url.protocol!=="https:"||url.hostname!=="developers.openai.com"||
    !url.pathname.startsWith("/api/docs/models/")||trust.model.checkedAt>now||trust.model.expiresAt<=now||
    trust.model.expiresAt-trust.model.checkedAt>7*86400_000||trust.model.maximumOutputTokens>trust.model.contextTokens)
  throw Error("独立操作员公钥或官方模型合同无效/过期。");
 return trust;
}
export function operatorBound(trust:OperatorTrust,output:number):number{
 if(!Number.isSafeInteger(output)||output<1||output>trust.model.maximumOutputTokens)throw Error("导演输出上限未核实。");
 // Whole documented context at the highest applicable uncached input rate,
 // plus the output cap. No tools or estimated token counts.
 const n=BigInt(trust.model.contextTokens)*BigInt(trust.model.inputMicrosPerMillion)+BigInt(output)*BigInt(trust.model.outputMicrosPerMillion);
 const bound=Number((n+999999n)/1000000n);
 if(!Number.isSafeInteger(bound)||bound<=0)throw Error("费用上界不明确。");return bound;
}
export function assertOperatorScope(trust:OperatorTrust,scope:ProviderScope){
 if(scope.provider!=="openai"||scope.apiVersion!=="v1"||scope.operatorPromoOnly!==true||scope.organizationId!==trust.organizationId||
    scope.remoteProjectId!==trust.projectId||scope.billingScope!=="openai:"+trust.organizationId||
    scope.model!==trust.model.id||scope.modelVersion!==trust.model.version||!fixedOperatorModel(scope.model,scope.modelVersion))
  throw Error("不是独立操作员批准的 OpenAI 组织、项目或模型。");
}
export function makeOperatorChallenge(trust:OperatorTrust,sessionId:string,scope:ProviderScope,
 info:{projectId:string;revision:number;requestId:string;preparationId:string;bodySha256:string;maxOutputTokens:number},now:number):OperatorChallenge{
 assertOperatorScope(trust,scope);parseOperatorTrust(trust,now);
 return challengeSchema.parse({version:1,operatorId:trust.operatorId,sessionId,nonce:randomUUID(),
 ...info,scope,applicationSha256:trust.applicationSha256,modelContract:trust.model,boundMicrosUsd:operatorBound(trust,info.maxOutputTokens),createdAt:now,
 expiresAt:Math.min(now+PREVIEW_TTL,trust.model.expiresAt)});
}
export function verifyOperatorStatement(trust:OperatorTrust,challenge:OperatorChallenge,value:unknown,now:number):SignedOperatorStatement{
 parseOperatorTrust(trust,now);assertOperatorScope(trust,challenge.scope);
 const parsed=signatureSchema.parse(value),s=parsed.statement,sig=Buffer.from(parsed.signature,"base64");
 if(sig.length!==64||sig.toString("base64")!==parsed.signature||
    !verify(null,Buffer.from(canonicalJson(s)),createPublicKey(trust.publicKeyPem),sig))
  throw Error("独立操作员核证签名不匹配。");
 if(canonicalJson(s.challenge)!==canonicalJson(challenge)||s.operatorId!==trust.operatorId||
    challenge.operatorId!==trust.operatorId||challenge.applicationSha256!==trust.applicationSha256||canonicalJson(challenge.modelContract)!==canonicalJson(trust.model)||challenge.createdAt>now||challenge.expiresAt<=now||
    challenge.expiresAt>challenge.createdAt+PREVIEW_TTL||s.checkedAt<challenge.createdAt||s.checkedAt>now||
    s.expiresAt<=now||s.expiresAt>s.checkedAt+PROOF_TTL||s.expiresAt>challenge.expiresAt||
    s.expiresAt+OPERATOR_TIMEOUT_MS>=s.grantExpiresAt||
    (s.keyExpiresAt!==null&&s.expiresAt+OPERATOR_TIMEOUT_MS>=s.keyExpiresAt)||
    challenge.boundMicrosUsd!==operatorBound(trust,challenge.maxOutputTokens)||
    challenge.boundMicrosUsd>Math.floor(s.grantBalanceMicrosUsd/2))
  throw Error("独立操作员核证不匹配、已过期或赠金余量不足。");
 return parsed;
}
export interface OperatorPromoEvidence{
 readonly funding:"operator-verified-openai-promo-only";
 readonly requestId:string;readonly billingScope:string;readonly proofId:string;
 readonly boundMicrosUsd:number;readonly availableMicrosUsd:number;readonly expiresAt:number;
 readonly signed:SignedOperatorStatement;
}
/** Private Worker authority: signature then exact immutable body. Plain JSON
 * with identical fields is not a valid local proof. */
export function operatorEvidence(trust:OperatorTrust,challenge:OperatorChallenge,signed:unknown,
 request:PreparedRequest,preparationId:string,now:number):OperatorPromoEvidence{
 const verified=verifyOperatorStatement(trust,challenge,signed,now);
 const body=JSON.parse(request.body) as Record<string,unknown>;
 const input=z.array(z.object({role:z.literal("user"),content:z.array(z.object({type:z.literal("input_text"),text:z.string().min(1)}).strict()).length(1)}).strict()).length(1).safeParse(body.input);
 if(request.task!=="director"||request.id!==challenge.requestId||preparationId!==challenge.preparationId||
    request.target.projectId!==challenge.projectId||digest(request.body)!==challenge.bodySha256||
    canonicalJson(request.scope)!==canonicalJson(challenge.scope)||body.max_output_tokens!==challenge.maxOutputTokens||
    body.store!==false||body.service_tier!=="default"||body.model!==challenge.scope.model||!input.success||
    Object.keys(body).some(k=>!["model","input","max_output_tokens","text","store","service_tier"].includes(k)))
  throw Error("本次已签导演请求正文或范围已变化。");
 const proof:OperatorPromoEvidence=Object.freeze({funding:"operator-verified-openai-promo-only",
  requestId:request.id,billingScope:request.scope.billingScope,proofId:"operator:"+challenge.nonce,
  boundMicrosUsd:challenge.boundMicrosUsd,availableMicrosUsd:verified.statement.grantBalanceMicrosUsd,
  expiresAt:verified.statement.expiresAt,signed:verified});
 known.add(proof);return proof;
}
export function isOperatorPromoEvidence(value:OperatorPromoEvidence,request:PreparedRequest):boolean{
 return known.has(value)&&request.task==="director"&&request.scope.provider==="openai"&&request.scope.operatorPromoOnly===true&&
  value.requestId===request.id&&value.billingScope===request.scope.billingScope;
}
