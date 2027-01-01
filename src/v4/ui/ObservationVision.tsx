import { Eye } from "lucide-react";
import { useEffect, useState } from "react";
import type { VisionReview } from "../app/contracts";
import type { ExtraDesktopResponse } from "../app/extra-contracts";
import type { ObservationRecord } from "../observations";

type Observation = Extract<ExtraDesktopResponse, { kind: "observation" }>;
const usd = (micros: number) => "$" + (micros / 1_000_000).toFixed(6);

function parseLimit(text: string) {
  const parts = /^(\d{1,7})(?:\.(\d{1,6}))?$/u.exec(text.trim());
  return parts ? Number(parts[1]) * 1_000_000 + Number((parts[2] ?? "").padEnd(6,"0")) : 0;
}

export function ObservationVision({ result, selected, busy, lock }: {
  result: Observation; selected: string[]; busy: boolean; lock(running: boolean): void;
}) {
  const { projectId, revision, observationId } = result;
  const [review, setReview] = useState<VisionReview>();
  const [question, setQuestion] = useState("");
  const [consent, approve] = useState(false);
  const [heldConsent, acknowledge] = useState(false);
  const [limit, setLimit] = useState("");
  const [message, setMessage] = useState("");
  const [record, setRecord] = useState<ObservationRecord>();
  const [expired, setExpired] = useState(false);
  const ids = result.manifest.frames.filter(f => selected.includes(f.id)).map(f => f.id);
  const request = { kind: "cloudVision" as const, projectId, revision, observationId, question,
    ...(ids.length ? { frameIds: ids } : { useContactSheet: true }) };
  const paidLimitMicrosUsd = parseLimit(limit);
  const held = review?.heldReview;
  const withinLimit = !review?.paid || paidLimitMicrosUsd >= (held?.totalMicrosUsd ?? review.ceilingMicrosUsd);
  const mayApprove = withinLimit && (!held || heldConsent);
  useEffect(() => {
    if (!review) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, review.expiresAt - Date.now()));
    return () => {
      window.clearTimeout(timer);
      void window.aivoraV4.request({ kind: "cloudVision", projectId, revision, observationId, phase: "cancel", digest: review.digest })
        .catch(() => undefined);
    };
  }, [review]);

  async function run(confirmed?: VisionReview) {
    if (busy) return;
    lock(true);
    setMessage("");
    setRecord(undefined);
    try {
      if (confirmed && (!consent || !mayApprove || Date.now() >= confirmed.expiresAt)) throw Error("请重新核对本次审片。");
      const response = await window.aivoraV4.request(confirmed
        ? { ...request, phase: "confirm", digest: confirmed.digest, consent: true,
            ...(confirmed.heldReview ? { acknowledgeHeldRequestId: confirmed.heldReview.requestId } : {}),
            ...(confirmed.paid ? { paidLimitMicrosUsd } : {}) }
        : { ...request, phase: "prepare" });
      if (response.kind === "visionReview") {
        setExpired(false);
        setReview(response.review);
      } else if (response.kind === "visionCached") {
        setMessage("本次读取已保存的相同请求，未重新上传或扣费。");
        setRecord(response.record);
      } else if (response.kind === "project" && confirmed) {
        const history = await window.aivoraV4.request({
          kind: "listObservations", projectId, revision: response.snapshot.revision,
        });
        const saved = history.kind === "observationHistory" && history.records.find(({record: r}) =>
          r.observer.kind === "vlm" && r.observer.requestId === confirmed.requestId);
        setMessage(response.lastProjectWarning ?? (saved ? "已收到本次审片回执。" : "回执尚待核对，请重开原工程查看记录，勿重复发送。"));
        if (saved) setRecord(saved.record);
      } else throw Error("未取得可用的审片回执。");
    } catch (error) {
      setMessage((error instanceof Error ? error.message : String(error)) +
        (confirmed ? " 在剪辑页顶部展开「本工程的云端原单」并刷新本机记录，核对费用前请勿重发。" : ""));
    } finally {
      if (confirmed) setReview(undefined);
      approve(false);
      acknowledge(false);
      setLimit("");
      lock(false);
    }
  }

  function cancel() {
    if (!review) return;
    setReview(undefined);
    setLimit("");
    approve(false);
    acknowledge(false);
    setMessage("已取消本次核对，未提交。");
  }

  return <section className="stack-8" data-testid="vision-review" style={{overflowWrap:"anywhere"}}>
    <label className="field">给 GPT 的检查重点（选填，随图片发送）
      <textarea value={question} maxLength={600} disabled={busy || !!review}
        placeholder="例如，核对纸张和指尖相对书页的位置。分清看见的问题和可行的局部修正。"
        onChange={e => setQuestion(e.target.value)} />
    </label>
    {!review && !question && <div className="row wrap">
      {["门框、铰链与人物过门进度。反打时门是否重推，服饰和灯位是否连续？",
        "同一摊开的书、压页和手的位置。按帧分清留缝、触纸、夹紧、平抽和上掀。字迹与署名实际能读到什么？",
        "分别抄录票面与手记里确实看清的车次、字样及所属物件，说明遮挡与前后差异。"].map((topic,i)=>
        <button key={topic} disabled={busy} onClick={() => setQuestion(
          "先独立描述逐帧可见事实，注明证据帧，无法判断的地方明确保留。核对" + topic +
          "检查用色、材质、光向与人物身份。再单列最小修订动作和应保留的部分，不推测声音。"
        )}>{["过门连戏","手与纸","票据对读"][i]} · 填入检查重点</button>)}
    </div>}
    {!review && <button data-testid="vision-prepare" disabled={busy} onClick={() => void run()}>
      <Eye size={14} strokeWidth={1.75} aria-hidden="true" /> 核对 GPT 审片 · {ids.length ? ids.length + " 张选中帧" : "整张接触表"}（暂不上传）
    </button>}
    {review && <>
      <strong>OpenAI API · {review.model} · 版本 {review.modelVersion}</strong>
      <small>账户 {review.account} · {review.accountId} · 远端项目 {review.remoteProjectId} · 结算范围 {review.billingScope}</small>
      <small>本工程 {review.projectId} · 修订 {review.revision} · 目录读取于 {new Date(review.checkedAt).toLocaleString()}。目录列名不保证模型能看图。</small>
      <p>{review.layout === "sheet" ? "整张接触表，含下列全部帧" : "仅按以下顺序发送选中静帧"}。不传整片、音轨、人工意见或其他工程材料。</p>
      {review.frames.map(f => <small key={f.id}>{f.id} · {f.role} · 镜 {f.shotId} · 版本 {f.takeId}
        · 第 {f.frameIndex} 帧（从零计） · {(f.sourceTick/240000).toFixed(4)} 秒</small>)}
      {review.images.map(image => <small key={image.id}>{image.id} · {image.mimeType} · {image.byteLength} 字节 · SHA-256 {image.sha256}</small>)}
      <label className="field">实际发送的提示全文
        <textarea rows={8} readOnly value={review.prompt} />
      </label>
      <small>输出上限 {review.maxOutputTokens} tokens · 请求正文 SHA-256 {review.bodySha256} · 单号 {review.requestId}</small>
      <strong>本笔本地费用上界 {usd(review.ceilingMicrosUsd)} · {review.priceSource}</strong>
      {held && <section className="stack-8" data-testid="vision-held-review">
        <strong>原单仍待核对</strong>
        <small>原单号 {held.requestId} · 服务商跟踪号 {held.responseId}</small>
        <p>原单预占 {usd(held.boundMicrosUsd)} ＋ 本次跨镜审片上界 {usd(review.ceilingMicrosUsd)}，
          合计 {usd(held.totalMicrosUsd)}。实际扣费以服务商账单为准。</p>
      </section>}
      <p className="hint">{review.paid ? "Tier 3 可能扣实付。上界来自本地报价，供应商未承诺硬封顶，不能保证只花赠金。" : "仅按本次核实的资金来源授权。"}
        核对截至 {new Date(review.expiresAt).toLocaleTimeString()}，编辑后需重新核对。</p>
      {review.reason || expired ? <p role="alert">{review.reason || "本次核对已过期。"}</p> : <>
        {review.paid && <label className="field">{held ? "两笔合计允许上限" : "本次允许的实付上限"}（美元，最多六位小数）
          <input data-testid="vision-limit" inputMode="decimal" value={limit} disabled={busy}
            onChange={e => { setLimit(e.target.value); acknowledge(false); approve(false); }} />
        </label>}
        {held && <label><input type="checkbox" data-testid="vision-held-consent" disabled={busy || !withinLimit}
          checked={heldConsent} onChange={e => { acknowledge(e.target.checked); approve(false); }}/>
          我确认原单保留预占、不重发、不结算，仅新增一笔上述两镜接缝的审片。</label>}
        <label><input type="checkbox" data-testid="vision-consent" disabled={busy || !mayApprove}
          checked={consent} onChange={e => approve(e.target.checked)}/>
          我有权上传上述图片和提示，已核对账户与费用，仅授权这一次审片。建议由我选择和修改。</label>
        <button className="primary" data-testid="vision-confirm" disabled={busy || !consent || !mayApprove}
          onClick={() => void run(review)}>确认上传并审片一次</button>
      </>}
      <button disabled={busy} onClick={cancel}>取消核对</button>
    </>}
    {message && <p role="status">{message}</p>}
    {record && <>
      <strong>{record.status === "current" ? "当前依据" : "历史依据"} · {record.observer.kind === "vlm" && record.observer.responseId}</strong>
      {record.outcome === "insufficient-evidence" && <p>提供的帧不足以判断。</p>}
      {record.outcome === "no-reportable-findings" && <p>本次抽样未报告问题，仍需人工看片。</p>}
      {record.findings.map((f,i) => <p key={i}>{f.kind === "fact" ? "模型观察" : "可选返修建议"} · {f.frameIds.join("、")} · {f.text}</p>)}
      <small>打开“已保存人工观察 / 模型候选”，点击“查看已保存观察”，可逐项核对责任镜与允许修改的范围。未自动改片。</small>
    </>}
  </section>;
}
