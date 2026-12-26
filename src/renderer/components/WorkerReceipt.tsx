import type { Job } from "@shared/types/domain";

export function WorkerReceipt({ job }: { job: Job }) {
  if (!job.remoteTaskId || job.kind !== "video") return null;
  try {
    const snapshot = JSON.parse(job.providerSnapshot);
    const r = snapshot?.workerReceipt;
    if (snapshot?.protocol !== "comfy-worker" || !r || !Number.isFinite(r.durationSec) ||
        !Array.isArray(r.images) || r.images.length > 6) return null;
    const entries = [
      ["请求", r.payload], ["正向文字", r.prompt], ["主图", r.primary],
      ...r.images.map((sha: unknown, i: number) => ["参考图 " + (i + 1), sha]), ["运动参考", r.video],
    ].filter(([, sha]) => typeof sha === "string" && /^[a-f0-9]{64}$/.test(sha));
    return <details className="break-all text-xs">
      <summary>Worker 已返回任务号 · {r.durationSec} 秒 · 核对发送摘要</summary>
      <p>SHA-256 按实际请求和编码后的素材计算。节点是否使用、画面是否达标仍需核验。</p>
      {entries.map(([label, sha]) => <p key={label}>{label} · {sha}</p>)}
    </details>;
  } catch { return null; }
}
