import type { Job } from "@shared/types/domain";
import { spatialRoles } from "@shared/direction-trace";

const sha = (value: unknown): string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : "";
const role = (value: unknown) => value === "first_frame" ? "首图" : value === "last_frame" ? "尾图" :
  value === "scene" ? "场景" : value === "character" ? "角色" : value === "prop" ? "道具" : "参考";

export function WorkerReceipt({ job }: { job: Job }) {
  if (job.kind !== "video") return null;
  try {
    const snap = JSON.parse(job.providerSnapshot);
    const worker = snap?.protocol === "comfy-worker";
    const google = snap?.protocol === "gemini-official";
    const plan = snap?.controlPlan;
    const proof = worker ? snap.workerReceipt : google ? snap.googleControlReceipt : undefined;
    const local = plan?.direction ? spatialRoles(plan.direction) : [];
    const event = plan?.direction?.eventId;
    const prepared = snap?.requestSnapshot?.referenceItems;
    const slots = snap?.requestSnapshot?.sentReferenceItems;
    if (!plan && !proof && !Array.isArray(slots)) return null;
    const encoded = Array.isArray(proof?.images) && proof.images.length <= 9 ? proof.images.map(sha) as string[] : [];
    const hasProof = !!job.remoteTaskId && !!sha(proof?.payload) && !!sha(proof?.prompt);
    const sent = worker && !encoded.length && sha(proof?.primary) ? [sha(proof.primary)] : encoded;
    const countMismatch = hasProof && Array.isArray(slots) && slots.length !== sent.length;
    const mismatch = countMismatch || (hasProof && plan && (sha(plan.prompt) !== sha(proof.prompt) ||
      sha(plan.motion) !== sha(proof.video)));
    return <details className="break-all text-xs">
      <summary>{worker ? "Worker" : google ? "Google" : "视频"} 控制证据 · {job.remoteTaskId ? "已记录任务号" : "受理待核"}</summary>
      {typeof event === "string" && /^[a-f0-9-]{36}$/i.test(event) && <p>技法应用记录 {event.slice(0, 8)}</p>}
      {local.length > 0 && <p>本地布置 · {local.join("、")}。下方只按发送摘要判断输入。</p>}
      <p>本地 · {Array.isArray(prepared) ? prepared.length + " 张备选参考" : "未记录参考清单"}。
        {plan?.hasSpatialPlan ? "已记录空间方案，简化预演不等于实拍或回片。" : "空间预演来源待核。"}</p>
      <p>批准 · {Array.isArray(slots) ? slots.length + " 个拟发图片槽" : "旧任务缺槽位记录"}。
        {!plan && "历史记录，批准范围仍需核对。"}
        {plan?.spatialText && "空间文字指引。"}{plan?.spatialImage && "含空间预演参考图。"}
        {google ? "当前入口不发运动视频。" : sha(plan?.motion) ? "有运动视频。" : "未记录运动视频。"}</p>
      {Array.isArray(slots) && slots.slice(0, 9).map((item: { role?: unknown; mediaSha256?: unknown }, i: number) =>
        <p key={i}>{i + 1} · {role(item?.role)} · 源摘要 {sha(item?.mediaSha256) || "缺失"}</p>)}
      <p>发出 · {hasProof ? "已记录本地请求 SHA-256，图片按传输编码后计算，可能不同于源摘要。" : "缺少可对照的发送摘要，不能从批准清单推断已发。"}</p>
      {hasProof && <>
        <p>请求 {sha(proof.payload)}</p><p>正向文字 {sha(proof.prompt)}</p>
        {worker && sha(proof.primary) && <p>主图 {sha(proof.primary)}</p>}
        {encoded.map((hash, i) => <p key={i}>图槽 {i + 1} · {hash || "缺失"}</p>)}
        {worker && sha(proof.video) && <p>运动参考 {sha(proof.video)}</p>}
        {mismatch && <p role="alert">请求摘要和批准槽位存在差异，请保留原记录核对。</p>}
      </>}
      <p>受理 · {hasProof ? "已收到远端任务号，仅证明任务层受理。" : job.remoteTaskId ? "已登记任务号，需核对来源及受理记录。" : "未记录远端任务号，请先核账。"}</p>
      <p>实际使用 · 未取得逐槽使用证据，不能推定模型或节点采纳了全部输入。</p>
      <p>画面表现 · {job.status === "succeeded" ? "已返回，请在候选中核对前后帧和实际动作。" : "等待回片或人工复核。"}</p>
    </details>;
  } catch { return null; }
}
