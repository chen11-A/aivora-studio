import { useMemo } from "react";
import { performanceUse } from "@shared/performance-use";
import type { ProjectWorkspace } from "@shared/types/domain";

export function PerformanceUsePanel({ workspace }: { workspace: ProjectWorkspace }) {
  const rows = useMemo(() => performanceUse(workspace), [workspace]);
  if (!rows.length) return null;
  return <details className="space-y-2" data-testid="performance-use">
    <summary>表演取舍与实际剪辑 · {rows.length} 个版本</summary>
    <p>按作者记录的观看顺序和单次动作追溯原片或一次原速拼接。入片仅表示剪辑时窗覆盖，遮挡、声音和手修文字另核。
      未记录观看、没有选用与明确退回分开。一次取舍不会自动变成偏好或 3D 成效。</p>
    <div className="max-h-72 overflow-y-auto">
      {rows.map(r => <div key={r.take} className="border-t py-1">
        <p>{r.title} · V{r.version} · {r.selected ? "当前选中" : "未选用"}{r.rejected && " · 已退回或标废"}</p>
        <p>{r.order ? "自报观看顺序 " + r.order : "观看顺序未记录"} · {r.reason ?? "取舍原因未记录"}</p>
        {r.attempts.map(({a,status}, i) => <p key={a.id}>第 {i+1} 次 · {a.action} · {a.start}–{a.end} 秒 · {a.outcome} · {status}
          {a.pauseFrom != null && " · 停顿 " + a.pauseFrom + "–" + a.start + " 秒，" + a.pauseChoice}。{a.note}</p>)}
      </div>)}
    </div>
  </details>;
}
