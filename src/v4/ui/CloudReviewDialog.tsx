import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { CloudDecision, DesktopRequest, DesktopResponse, SingleCloudReview } from "../app/contracts";

const actions = {
  cloudWriter:"云端编剧", cloudDirector:"云端导演提案", cloudImage:"生成设定图", cloudVideo:"生成镜头视频",
  cloudVoice:"生成角色配音", cloudSpeechAlign:"语音词级对齐",
};

function parseUsd(input: string) {
  const parts = /^(\d{1,7})(?:\.(\d{1,6}))?$/u.exec(input.trim());
  if (!parts) return 0;
  const amount = Number(parts[1])*1_000_000 + Number((parts[2] ?? "").padEnd(6,"0"));
  return Number.isSafeInteger(amount) ? amount : 0;
}

export function CloudReviewDialog({review,decide}:{
  review:SingleCloudReview; decide:(limit?:number)=>void;
}) {
  const [value,setValue] = useState("");
  const [consent,setConsent] = useState(false);
  const [preserve,setPreserve] = useState(false);
  const prior = review.separateReview;
  const work = review.independentWork;
  const [expired,setExpired] = useState(Date.now() >= review.expiresAt);
  useEffect(() => {
    const timer = window.setTimeout(()=>setExpired(true),Math.max(0,review.expiresAt-Date.now()));
    return () => window.clearTimeout(timer);
  },[review.expiresAt]);
  const limit = parseUsd(value);
  const valid = (!review.paid || limit >= review.ceilingMicrosUsd) && (!(prior || work) || preserve);
  const reason = review.reason || (expired ? "核价已过期。请取消后重新核价。" : "");
  return <section className="stack-8" data-testid="cloud-review" style={{overflowWrap:"anywhere"}}>
    <h2 id="single-cloud-title">{actions[review.action]} · 本地核价</h2>
    <strong>{review.projectTitle} · 修订 {review.revision} · {review.target}</strong>
    <p>{review.provider} API · {review.model} · 版本 {review.modelVersion}</p>
    <small>账户 {review.account} · {review.accountId} · 远端项目 {review.remoteProjectId} · 结算范围 {review.billingScope}</small>
    <small>目录读取于 {new Date(review.checkedAt).toLocaleString()} · 核价截至 {new Date(review.expiresAt).toLocaleTimeString()}</small>
    <p>尚未上传或预占。本次{review.media.length ? "附带以下媒体" : "只发送文字和参数"}，返回内容待人工核对。</p>
    {review.media.map((entry,i)=><small key={i}>
      {i+1}. {entry.role} · {entry.mimeType} · {entry.byteLength} 字节 · SHA-256 {entry.sha256}
    </small>)}
    {review.action === "cloudVideo" && <p className="hint">首尾和参考仅作输入。回片需核对实际内容、裁窗及原声，不会自动替换。</p>}
    {review.requestText && <label className="field">将发送的原文
      <textarea readOnly rows={5} value={review.requestText} />
    </label>}
    <details><summary>本次请求明细及单号</summary>
      <small>工程 {review.projectId} · 凭据版本 {review.credentialRevision}</small>
      <p>单号 {review.requestId}</p>
      <p>正文 SHA-256 {review.bodySha256}</p>
      <label className="field">完整参数（媒体字节以摘要表示）
        <textarea readOnly rows={7} value={review.details} />
      </label>
    </details>
    <strong>本笔费用上界 USD {(review.ceilingMicrosUsd/1_000_000).toFixed(6)}</strong>
    <small>{review.priceSource} · 本地估算，供应商账单可能不同。</small>
    {reason ? <p role="alert">{reason}</p> : <>
      {review.paid && <>
        <label className="field">本次允许的实付上限（美元，最多六位小数）
          <input data-testid="cloud-limit" inputMode="decimal" autoComplete="off" value={value}
            onChange={event=>{setValue(event.target.value);setConsent(false);setPreserve(false);}}/>
        </label>
        <p className="hint">{limit < review.ceilingMicrosUsd && value ? "请输入不低于本笔报价的有效金额。" : ""}
          可能扣实付。上限仅用于本地核价，供应商未承诺硬封顶。</p>
      </>}
      {work && <section className="stack-8">
        <strong>保留 {work.count} 笔既有预占 USD {(work.heldMicrosUsd/1e6).toFixed(6)}</strong>
        <small>含本笔报价的累计预占上界 USD {((work.heldMicrosUsd+review.ceilingMicrosUsd)/1e6).toFixed(6)}。
          预占不代表已扣费。旧单摘要 {work.stamp.slice(0,16)}。</small>
        <label><input type="checkbox" data-testid="cloud-preserve-work" checked={preserve}
          onChange={event=>{setPreserve(event.target.checked);setConsent(false);}}/>
          我确认保留全部旧预占，不结算、不重发。只批准本次独立任务，不授权后续轮次或其他镜头。</label>
      </section>}
      {prior && <section className="stack-8">
        <strong>OpenAI 审片仍预留 USD {(prior.heldMicrosUsd/1_000_000).toFixed(6)}</strong>
        <small>原单 {prior.oldId.slice(0,12)} 待核，跨镜审片 {prior.visionId.slice(0,12)} 已收。两家合计预留上限
          USD {((prior.heldMicrosUsd+review.ceilingMicrosUsd)/1_000_000).toFixed(6)}，实付分别核对。</small>
        <label><input data-testid="cloud-preserve" type="checkbox" checked={preserve}
          onChange={event=>{setPreserve(event.target.checked);setConsent(false);}}/>
          保留两笔审片预占，不重发也不结算。本次只向 Google 发送这一个镜头。</label>
      </section>}
      <label><input data-testid="cloud-consent" type="checkbox" disabled={!valid} checked={consent}
        onChange={event=>setConsent(event.target.checked)} />
        我有权发送上述内容，已核对账户与费用，仅授权本次请求。</label>
    </>}
    <div className="row wrap">
      <button data-testid="cloud-cancel" onClick={()=>decide()}>取消核价</button>
      {!reason && <button data-testid="cloud-confirm" className="primary" disabled={!consent || !valid}
        onClick={()=>{ if (valid && consent && Date.now()<review.expiresAt) decide(limit); }}>
        确认并发送一次
      </button>}
    </div>
  </section>;
}

async function choose(review:SingleCloudReview):Promise<CloudDecision> {
  const dialog = document.createElement("dialog");
  dialog.setAttribute("role","dialog");
  dialog.setAttribute("aria-labelledby","single-cloud-title");
  Object.assign(dialog.style,{width:"min(650px,94vw)",maxHeight:"88vh",padding:"22px",background:"var(--surface)",
    color:"var(--text)",border:"1px solid var(--line-strong)",borderRadius:"var(--r-lg)",overflowY:"auto"});
  document.body.append(dialog);
  const root = createRoot(dialog);
  const {projectId,revision,digest} = review;
  const basis = {projectId,revision,digest};
  try {
    const limit = await new Promise<number|undefined>(resolve=>{
      dialog.oncancel = dialog.onclose = () => resolve(undefined);
      root.render(<CloudReviewDialog review={review} decide={resolve} />);
      dialog.showModal();
    });
    return limit === undefined ? {...basis,kind:"cancelCloud"} : {...basis,kind:"confirmCloud",consent:true,
      ...(review.paid ? {paidLimitMicrosUsd:limit} : {}),
      ...(review.independentWork ? {preserveReviewStamp:review.independentWork.stamp} :
        review.separateReview ? {preserveReviewStamp:review.separateReview.stamp} : {})};
  } finally {
    if (dialog.open) dialog.close();
    root.unmount();
    dialog.remove();
  }
}

/** Retain the existing App action lock from local preparation until explicit cancel or dispatch. */
export async function requestWithCloudReview(message:DesktopRequest):Promise<DesktopResponse> {
  const result = await window.aivoraV4.request(message);
  if (result.kind !== "cloudReview") return result;
  const decision = await choose(result.review);
  try {
    return await window.aivoraV4.request(decision);
  } catch (error) {
    if (decision.kind === "cancelCloud") throw error;
    throw Error((error instanceof Error ? error.message : String(error)) + " 若已有提交记录，请先核对原单，勿重复发送。");
  }
}
