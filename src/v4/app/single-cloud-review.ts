import { cutWritten } from "./fine-archive";
import { inspectIndependent, bindIndependent, assertIndependentSubmission, openOrders, type WorkContext } from "../providers/independent-work";
import { randomUUID } from "node:crypto";
import { canonicalJson, detached } from "../core/json";
import { digest } from "../providers/contracts";
import { activeRevisionCards } from "../film/feedback";
import { currentDirectorProposal } from "../film/validation";
import { directorRunState } from "../story/director-run";
import { activeEntries, writerPreview } from "../story/writer-session";
import { stagePlanningContext } from "../stage/planning";
import { rebindRoom } from "../stage/room-direction";
import { bindRetake, reviewedRetake } from "../providers/reviewed-retake";
import { quoteMaxCostCeiling, type PreparedRequest, type QuoteParameters, type RuntimeStore, type RuntimeTask } from "../providers";
import type { CloudDecision, SingleCloudRequest, SingleCloudResponse, SingleCloudReview, Snapshot } from "./contracts";

export interface SingleCloudTicket {
  readonly attemptId: string;
  authorize(request: PreparedRequest, task: RuntimeTask, params: QuoteParameters, seal: string, basis?: string):
    ReturnType<RuntimeStore["authorizeRequest"]>;
  assertSubmission(task: RuntimeTask, body: RequestInit["body"]): void;
}

interface Host {
  readonly runtimeStore: RuntimeStore;
  /** The session object is stable across calls, unlike the scoped RuntimeStore proxy. */
  readonly vision: object;
  readonly instanceKey?: string;
  readonly sessionEpoch?: number;
  readonly currentInstance?: () => string;
  readonly ownsRequest?: (id:string) => boolean;
}
interface Ticket {
  request: SingleCloudRequest;
  attemptId: string;
  issuedAt: number;
  digest?: string;
  expiresAt?: number;
  submitting?: boolean;
}
const sessions = new WeakMap<object, Ticket>();

/** The gateways stage receipts on success. Interrupt before their authorization line on a quote,
 * so preparation uses the exact same provider compiler without constructing a fake receipt. */
class QuoteReady extends Error {
  constructor(readonly review: SingleCloudReview) { super("本地报价已准备"); }
}

// Adoption changes scriptRevision to draft-<requestId>. Recover the source chain
// only for a shot of that adopted plan. Its superseded pairs still cost money.
export function adoptedRejections(snapshot: Snapshot, shotId: string, store: RuntimeStore) {
  const { film } = snapshot;
  const staging = film.writers?.staging;
  const reject = () => {
    if (staging !== undefined) throw Error("旧单归属或拍前调度与本次采用稿不符，请核对原稿、终审及机位。");
    return new Set<string>();
  };
  const proposal = currentDirectorProposal(film);
  const draft = film.writers?.entries.find(e => film.scriptRevision === "draft-" + e.requestId);
  if (!proposal || !draft || !("shots" in draft.result) || draft.result.round !== 2 ||
      draft.episodeId !== (snapshot.production.activeEpisodeId ?? snapshot.episodes[0]?.id)) return reject();
  const source = film.scriptSources.find(s => s.id === draft.sourceId);
  if (!source || digest(source.text) !== source.sha256) return reject();
  const original = { ...snapshot, project: { ...snapshot.project, scriptText: source.text },
    film: { ...film, scriptRevision: source.id } };
  const entries = activeEntries(original);
  if ((!staging && entries.length < 5) || entries.at(-2) !== draft || directorRunState(entries).state !== "ready")
    return reject();
  const review = entries.at(-1)!;
  // The remote review saw the unedited draft. Never substitute a later local rehearsal for it.
  const reviewed = writerPreview(original, draft);
  if (review.stageNotes !== [reviewed.layout.review, ...reviewed.film.warnings].join("\n")) return reject();
  if (staging !== undefined && (!staging || staging.draftId !== draft.requestId || staging.reviewId !== review.requestId ||
      typeof staging.notes !== "string" || !staging.notes.trim() || digest(staging.notes) !== staging.notesSha256))
    return reject();
  const { film: expected, layout } = staging ? writerPreview(original, draft, staging.notes) : reviewed;
  if (expected.script !== snapshot.project.scriptText || canonicalJson(expected.proposal) !== canonicalJson(proposal) ||
      canonicalJson(expected.outline) !== canonicalJson(film.outline) || !expected.proposal.shots.some(s => s.id === shotId))
    return reject();
  if (staging) {
    for (const world of layout.worlds) {
      const saved = snapshot.stage.worlds.find(w => w.sceneId === world.sceneId);
      if (!saved) return reject();
      if (canonicalJson(world) === canonicalJson(saved)) continue;
      // A later change of approved art references can rebind the same camera and marks.
      const rebound = rebindRoom(world, stagePlanningContext(snapshot, world.sceneId));
      if (!rebound || canonicalJson(rebound) !== canonicalJson(saved)) return reject();
    }
  }

  // A project copy or a fabricated pass cannot make an unrelated hold eligible.
  const orders = new Map(openOrders(store.ledger.database).map(r => [r.request_id, r]));
  for (const entry of entries) {
    const order = orders.get(entry.requestId);
    if (!order || order.project_id !== snapshot.project.id || order.response_id !== entry.responseId ||
        order.body_sha !== entry.bodyDigest || order.claimed_at == null ||
        order.received_task !== "director" || order.target_id !== "writer:" + entry.result.round ||
        order.received_project !== snapshot.project.id) return reject();
  }
  if (orders.get(review.requestId)?.validated_payload_sha256 !== digest(canonicalJson(review.result))) return reject();
  return new Set(entries.slice(1, -2).map(e => e.requestId));
}

function requestSummary(source: SingleCloudRequest, prepared: PreparedRequest, params: QuoteParameters) {
  // Only decode bodies produced by our adapters. No binary payload or credential goes over IPC.
  const wire = JSON.parse(prepared.body);
  const media: SingleCloudReview["media"] = [];
  const attach = (role: string, mimeType: string, data: string) => {
    const bytes = Buffer.from(data,"base64");
    const sha256 = digest(bytes);
    media.push({role, mimeType, sha256, byteLength:bytes.length});
    return "SHA-256 " + sha256;
  };
  const parts = Array.isArray(wire.input) ? wire.input : wire.content ?? [];
  for (const part of parts) {
    if (typeof part.data === "string") {
      const role = part.type === "audio" ? "独立配音 WAV" :
        wire.generation_config?.video_config?.task === "image_to_video" ? (media.length ? "尾帧" : "首帧") : "普通参考";
      part.data = attach(role, part.mime_type, part.data);
    }
    if (part.type === "image_url") {
      const [prefix, encoded] = part.image_url.url.split(",");
      const role = part.role === "first_frame" ? "首帧" : part.role === "last_frame" ? "尾帧" : "普通参考";
      part.image_url.url = attach(role, prefix.slice(5,-7), encoded);
    }
  }
  const requestText: string = wire.prompt ?? wire.contents?.[0]?.parts?.[0]?.text ??
    parts.find((part: {type:string}) => part.type === "text")?.text ?? parts[0]?.content?.[0]?.text ?? "";
  const target = (() => {
    switch (source.kind) {
      case "cloudVideo": {
        const mode = source.reshootMode === "shot-endpoints" ? "本镜首尾保留 · 两张实帧" :
          source.reshootMode === "tail-extend" ? "尾段续拍 · 零起第 " + source.splitAtFrame + " 帧" :
          source.reshootMode === "seam-bridge" ? "接缝桥接 · 下一镜 " + source.nextShotId : "完整镜头";
        return [source.shotId,mode,params.durationSec+" 秒",params.resolution,wire.ratio ?? wire.response_format?.aspect_ratio].join(" · ");
      }
      case "cloudWriter": return "编剧第 " + source.round + " 轮 · " + source.targetSeconds + " 秒 · 最多 " + params.maxOutputTokens + " tokens";
      case "cloudDirector": return "当前提纲全部节拍 · 输出最多 " + params.maxOutputTokens + " tokens";
      case "cloudImage": return [source.entityId,source.variantId,source.role,wire.size,wire.quality].filter(Boolean).join(" · ");
      case "cloudVoice": return [source.shotId,source.beatId,source.subtitle?.language,wire.generation_config.speech_config[0].voice,
        parts[0].content[0].annotations[0].style].filter(Boolean).join(" · ");
      case "cloudSpeechAlign": return [source.lineId,source.audioClipId,source.language,"完整独立音频，按 " + params.durationSec + " 秒估价"].join(" · ");
    }
  })();
  return { target, media, requestText, details: JSON.stringify(wire,null,2) };
}

function compileReview(
  host: Host, ticket: Ticket, snapshot: Snapshot, request: PreparedRequest, task: RuntimeTask,
  params: QuoteParameters, seal: string, inputBasis?: string,
) {
  const {runtimeStore:store} = host;
  const {scope} = request;
  const now = Date.now();
  const account = store.findAccount(scope.accountId);
  if (!account?.checkedAt || (account.videoOnly && task !== "video")) throw Error("当前账户或任务目录无效。");
  if (store.ledger.find(request.id)) throw Error("本单已有记录，请核对原单，不要重复提交。");
  const paid = account.fundingTier === "tier3_unverified";
  const zero = account.fundingTier === "tier1_zero_paid";
  const proof = store.verifiedFunding(account,now);
  const provider = account.scope.provider;
  const quote = quoteMaxCostCeiling(provider,scope.model,task,params,ticket.issuedAt);
  if (!quote && !zero) throw Error("此模型暂无可核实的费用上界，禁止提交。");
  const amount = zero ? 0 : quote!.maxMicrosUsd;
  const usage = store.ledger.scopeUsage(scope.billingScope);
  const pending = store.ledger.pendingForApproval(scope.billingScope,provider);
  const draft = ticket.request;
  const cards = paid && pending.pending===1 && !store.getPolicy().grantOnlyMode && provider==="google" &&
    draft.kind==="cloudVideo" && draft.reshootMode==="shot-endpoints" && params.referenceImageCount===2
    ? activeRevisionCards(snapshot,draft.shotId).filter(c=>c.scope==="performance" &&
      c.evidence?.targetIndex===1 && c.evidence.basis.purpose==="seam") : [];
  const card = cards.length===1 ? cards[0] : undefined;
  const summary = requestSummary(ticket.request,request,params);
  const link = card?.evidence && summary.media.length===2 &&
    summary.media[0]?.role==="首帧" && summary.media[1]?.role==="尾帧" &&
    summary.requestText.includes(card.actionInstruction)
    ? {shotId:card.shotId,evidenceDigest:card.evidence.evidenceDigest,basis:canonicalJson(card.evidence.basis)} : undefined;
  const separateReview = link && host.ownsRequest ?
    reviewedRetake(store.ledger.database,pending,request,link,host.ownsRequest) : undefined;
  const work = draft.kind==="cloudWriter" && task==="director" && provider==="openai"
    ? {kind:"writer" as const, round:draft.round}
    : draft.kind==="cloudVideo" && task==="video" && provider==="google" ? {kind:"video" as const,shotId:draft.shotId} : undefined;
  if(draft.kind==="cloudWriter" && (!work || !host.ownsRequest)) throw Error("编剧单缺少可核对的来源或任务绑定。");
  const adopted = paid && work?.kind==="video" && !separateReview && !store.getPolicy().grantOnlyMode &&
    snapshot.film.scriptRevision.startsWith("draft-") ? adoptedRejections(snapshot,work.shotId,store) : undefined;
  const ctx:WorkContext|undefined = paid && work && host.ownsRequest && !separateReview && !store.getPolicy().grantOnlyMode
    ? {work,owns:host.ownsRequest,cutWritten:cutWritten(store,snapshot.project.id,host.ownsRequest),grantOnly:()=>store.getPolicy().grantOnlyMode,
       retired:(id,response,round,hash)=>{
         const chain=snapshot.film.writers?.entries??[];
         const at=chain.findIndex(e=>e.requestId===id&&e.responseId===response&&e.bodyDigest===hash&&e.result.round===round);
         if(at<1)return false;
         if(adopted) return adopted.has(id);
         const review=chain[round===2?at+1:at], prior=chain[round===2?at:at-1];
         return !!review&&!!prior&&review.projectBasis===prior.projectBasis&&review.sourceId===snapshot.film.scriptRevision&&
           prior.result.round===2&&review.parentId===prior.requestId&&"pass" in review.result&&!review.result.pass&&
           review.result.blockers.length>0;
       },
       written:(id,response,round)=>snapshot.film.writers?.entries.some(e=>
         e.requestId===id && e.responseId===response && !("invalid" in e.result) && e.result.round===round)===true} : undefined;
  const hold=ctx ? inspectIndependent(store.ledger.database,request,ctx) : undefined;
  if(hold && !Number.isSafeInteger(hold.heldMicrosUsd+amount))throw Error("累计预占超出可核对范围。");
  const independentWork=hold?.count ? hold : undefined;
  const reason = paid && store.getPolicy().grantOnlyMode ? "仅赠金已启用，此账户不能保证仅扣赠金。" :
    !paid && !proof ? "缺少独立有效的资金证明，自填等级不能授权发送。" :
    paid && pending.held > 0 && !separateReview && !independentWork ? "仍有未核对的预占，请先核对原单。" :
    account.fundingTier === "tier2_isolated_grant" &&
    usage.heldMicrosUsd + usage.settledMicrosUsd + amount > account.grantCeilingMicrosUsd ? "剩余隔离赠金不足。" : undefined;
  const expiresAt = Math.min(ticket.issuedAt+120000, account.checkedAt+1800000, proof?.expiresAt ?? Infinity, quote?.expiresAt ?? Infinity);
  if (now < ticket.issuedAt || now >= expiresAt) throw Error("本次核价已过期，请重新核对。");
  const review = {
    action:ticket.request.kind, projectId:snapshot.project.id, projectTitle:snapshot.project.title, revision:snapshot.revision,
    requestId:request.id, provider, account:account.label, accountId:scope.accountId, credentialRevision:scope.credentialRevision,
    remoteProjectId:scope.remoteProjectId, billingScope:scope.billingScope, model:scope.model, modelVersion:scope.modelVersion,
    checkedAt:account.checkedAt, expiresAt, paid, ceilingMicrosUsd:amount, priceSource:zero?"独立零实付证明":quote!.priceSource,
    ...(independentWork ? {independentWork}:{}), ...(reason ? {reason}:{}), ...(separateReview ? {separateReview}:{}),
    bodySha256:digest(request.body), ...summary,
  };
  const hash = digest(canonicalJson([ticket.request, ticket.attemptId, ticket.issuedAt, host.instanceKey ?? null,
    host.sessionEpoch ?? null, store.ledger.identity(), seal, inputBasis ?? null, task, params, usage, review]));
  return {review:{...review,digest:hash},link,ctx,hold};
}

/** Consume before awaiting any snapshot, file decode, network operation or key lookup. */
export async function withCloudDecision<T>(
  host: Host, input: SingleCloudRequest | CloudDecision,
  snapshotFor: (request: SingleCloudRequest) => Promise<{kind:"project";directory:string;snapshot:Snapshot}>,
  run: (request: SingleCloudRequest, ticket: SingleCloudTicket, project: {kind:"project";directory:string;snapshot:Snapshot}) => Promise<T>,
): Promise<T | SingleCloudResponse | {kind:"cancelled"}> {
  const owner = host.vision;
  const prior = sessions.get(owner);
  if (input.kind === "cancelCloud") {
    if (prior?.digest && prior.digest === input.digest) sessions.delete(owner);
    return {kind:"cancelled"};
  }
  if (prior?.submitting) throw Error("已有单笔请求正在提交或等待结果，请勿重复操作。");
  let ticket: Ticket;
  if (input.kind === "confirmCloud") {
    if (!prior?.digest || prior.digest !== input.digest) throw Error("未核价、批准已失效或已使用，请先核对原单。");
    sessions.delete(owner);
    if (input.consent !== true || input.projectId !== prior.request.projectId || input.revision !== prior.request.revision ||
        Object.keys(input).some(k => !["kind","digest","consent","projectId","revision","paidLimitMicrosUsd","preserveReviewStamp"].includes(k)))
      throw Error("未明确同意本笔请求，或提交范围已变化。");
    if (!prior.expiresAt || Date.now() >= prior.expiresAt || Date.now() < prior.issuedAt)
      throw Error("本次核价已过期。");
    // No renderer-supplied parameters can replace any field of the reviewed draft.
    input = {...input};
    ticket = {...prior, digest:undefined, submitting:true};
  } else {
    ticket = {request:detached(input),attemptId:randomUUID(),issuedAt:Date.now()};
  }
  sessions.set(owner,ticket);
  const current = () => {
    if (sessions.get(owner) !== ticket || (host.currentInstance && host.currentInstance() !== host.instanceKey))
      throw Error("工程实例或待确认请求已变化，请重新核对。");
  };
  let approval: {task:RuntimeTask; expiresAt:number; bodySha256:string} | undefined;
  let preflight: (()=>void)|undefined;
  let preview = false;
  try {
    const project = await snapshotFor(ticket.request);
    current();
    const result = await run(ticket.request, {
      attemptId:ticket.attemptId,
      authorize(request,task,params,seal,basis) {
        current();
        if (approval || request.target.projectId !== ticket.request.projectId) throw Error("禁止重复授权或跨工程提交。");
        const {review,link,ctx,hold} = compileReview(host,ticket,project.snapshot,request,task,params,seal,basis);
        if (input.kind !== "confirmCloud") throw new QuoteReady(review);
        if (review.reason) throw Error(review.reason);
        if (review.digest !== input.digest) throw Error("实际输入、模型、目录、账户或费用已变化，请重新核价。");
        if (input.preserveReviewStamp!==(review.independentWork?.stamp ?? review.separateReview?.stamp))
          throw Error("需要单独确认保留全部旧预占，未提交。");
        if (review.paid && (!Number.isSafeInteger(input.paidLimitMicrosUsd) ||
            input.paidLimitMicrosUsd! < review.ceilingMicrosUsd)) throw Error("缺少有效实付上限或本笔报价超限。");
        const auth = host.runtimeStore.authorizeRequest(request, task, params, {
          now:Date.now(), ...(review.paid ? {singleRequestOverrideId:request.id} : {}),
        });
        if (auth.approval.maxMicrosUsd !== review.ceilingMicrosUsd || auth.credit.boundMicrosUsd !== review.ceilingMicrosUsd ||
            review.paid !== (auth.credit.funding === "explicit-paid-once")) throw Error("预占金额或费用来源已变化。");
        if(ctx && hold){
          const binding={ctx,hold,request,expiresAt:review.expiresAt,amount:review.ceilingMicrosUsd};
          bindIndependent(auth.credit,binding);
          preflight=()=>assertIndependentSubmission(host.runtimeStore.ledger.database,binding);
        }
        if (review.separateReview) {
          if (!link || !host.ownsRequest) throw Error("无法复核原审片，请重新核价。");
          bindRetake(auth.credit,{request,link,hold:review.separateReview,owns:host.ownsRequest,expiresAt:review.expiresAt});
        }
        approval = {task,expiresAt:review.expiresAt,bodySha256:review.bodySha256};
        return auth;
      },
      assertSubmission(task,body) {
        current();
        if (!approval || task !== approval.task || typeof body !== "string" || digest(body) !== approval.bodySha256 ||
            Date.now() >= approval.expiresAt || Date.now() < ticket.issuedAt) throw Error("本笔授权已失效或正文变化，未提交。");
        preflight?.();
      },
    }, project);
    return result;
  } catch (error) {
    if (!(error instanceof QuoteReady) || input.kind === "confirmCloud") throw error;
    current();
    if (!error.review.reason) {
      ticket.digest = error.review.digest;
      ticket.expiresAt = error.review.expiresAt;
      preview = true;
    }
    return {kind:"cloudReview",review:error.review};
  } finally {
    if (!preview && sessions.get(owner) === ticket) sessions.delete(owner);
  }
}
