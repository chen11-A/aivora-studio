import { useState } from "react";
import type { ProjectWorkspace } from "@shared/types/domain";
import type { ProductionLog } from "../../store/production-log";

const inputs = { viewers: "独立观看人数", understood: "首次无提示答对人数", wrongEdits: "误改次数", missed: "审片漏报次数" };

export function AudienceReview({ workspace, recording, log, save }: {
  workspace: ProjectWorkspace; recording: boolean; log?: ProductionLog;
  save: (change: (old: ProductionLog) => ProductionLog) => void;
}) {
  const [choice, setChoice] = useState("");
  const releases = (workspace.deliveryRecords ?? []).filter(r =>
    r.projectId === workspace.project.id && r.status === "published" && r.exportMode === "formal" &&
    r.techQcOk && r.contentQcOk && /^[a-f0-9]{64}$/i.test(r.outputSha256));
  const selected = releases.find(r => r.id === choice);
  const digest = selected?.outputSha256.toLowerCase();
  const response = digest ? log?.screening?.[digest] : undefined;
  const total = response?.viewers, correct = response?.understood;
  return <details>
    <summary>正式片独立观看与误改（人工自报）</summary>
    <p>先固定一个问题和可接受答案，让观众首次原速观看后独立作答。每人只计一次，排除看过目标的制作人员。相同成片共用一份记录。</p>
    <select className="aivora-input" value={choice} onChange={e => setChoice(e.target.value)} aria-label="成片版本">
      <option value="">{releases.length ? "选择正式片" : "暂无已发布的正式片"}</option>
      {releases.map(r => <option key={r.id} value={r.id}>{workspace.episodes.find(ep => ep.id === r.episodeId)?.title} · {r.createdAt} · {r.outputSha256.slice(0, 10)}</option>)}
    </select>
    {digest && <>
      <p>观众理解率（自报） {total && correct !== undefined && correct <= total ?
        correct + "/" + total + "（" + (100 * correct / total).toFixed(1) + "%）" : "未知"}</p>
      {total !== undefined && correct !== undefined && total < correct && <p role="alert">答对人数超过观看人数，请核对。</p>}
      {(Object.keys(inputs) as Array<keyof typeof inputs>).map(field => <label key={field}>{inputs[field]}
        <input type="number" min={0} max={1000000} step={1} className="aivora-input w-20"
          placeholder="未知" disabled={!recording} value={response?.[field] ?? ""} onChange={e => {
            const value = e.target.value;
            if (value && !e.target.validity.valid) return;
            save(old => ({ ...old, screening: { ...old.screening,
              [digest]: { ...old.screening?.[digest], [field]: value ? Number(value) : undefined } } }));
          }}/>
      </label>)}
      {!recording && <p>开启本机记录后可填写。未填的项目保持未知。</p>}
    </>}
  </details>;
}
