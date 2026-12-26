import { useMemo, useState } from "react";
import { Plus, Scissors, Trash2 } from "lucide-react";
import type { ProjectWorkspace, Shot, Take } from "@shared/types/domain";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

export function LongTakeSplitModal({
  open,
  workspace,
  shot,
  videoTake,
  onClose,
}: {
  open: boolean;
  workspace: ProjectWorkspace;
  shot: Shot;
  videoTake: Take | null;
  onClose: () => void;
}) {
  const showToast = useStudioStore((s) => s.showToast);
  const rawDur = Math.max(1, Number(videoTake?.durationSec ?? shot.durationSec ?? 6));
  const baseIn = Math.max(0, Number(shot.trimInSec ?? 0));
  const baseOut = shot.trimOutSec > baseIn + 0.1 ? Math.min(shot.trimOutSec, rawDur) : rawDur;
  const span = Math.max(1, baseOut - baseIn);

  const [mode, setMode] = useState<"split_subshots" | "assign_candidates">("split_subshots");
  const [cutPoints, setCutPoints] = useState<number[]>(() => [Number((baseIn + span / 2).toFixed(2))]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const epShots = useMemo(
    () => workspace.shots.filter((s) => s.episodeId === shot.episodeId).sort((a, b) => a.orderIndex - b.orderIndex),
    [workspace.shots, shot.episodeId],
  );
  const curIdx = epShots.findIndex((s) => s.id === shot.id);
  const followingShots = useMemo(() => (curIdx >= 0 ? epShots.slice(curIdx) : [shot]), [epShots, curIdx, shot]);

  const segments = useMemo(() => {
    const sorted = [...cutPoints].filter((c) => Number.isFinite(c)).sort((a, b) => a - b);
    const out: Array<{ trimInSec: number; trimOutSec: number; durationSec: number }> = [];
    let cursor = baseIn;
    for (const c of sorted) {
      out.push({ trimInSec: cursor, trimOutSec: c, durationSec: Number((c - cursor).toFixed(2)) });
      cursor = c;
    }
    out.push({ trimInSec: cursor, trimOutSec: baseOut, durationSec: Number((baseOut - cursor).toFixed(2)) });
    return out;
  }, [cutPoints, baseIn, baseOut]);

  const invalidSeg = segments.find((s) => s.durationSec < 0.5 || s.trimInSec < baseIn - 0.01 || s.trimOutSec > baseOut + 0.01);

  function addCutPoint() {
    const largest = segments.reduce((best, seg) => (seg.durationSec > best.durationSec ? seg : best), segments[0]!);
    const mid = Number(((largest.trimInSec + largest.trimOutSec) / 2).toFixed(2));
    setCutPoints((prev) => [...prev, mid].sort((a, b) => a - b));
  }

  async function handleConfirm() {
    if (!videoTake || invalidSeg || busy) return;
    setBusy(true);
    setError("");
    try {
      if (mode === "split_subshots") {
        const res = await getDesktopClient().splitLongTakeMultiCut({
          projectId: workspace.project.id,
          shotId: shot.id,
          cutPointsSec: cutPoints,
        });
        if (res.workspace) useStudioStore.setState({ workspace: res.workspace });
        showToast(res.message);
        if (res.ok) onClose();
      } else {
        const assignments = segments
          .map((seg, idx) => {
            const target = followingShots[idx];
            return target ? { shotId: target.id, trimInSec: seg.trimInSec, trimOutSec: seg.trimOutSec } : null;
          })
          .filter((x): x is { shotId: string; trimInSec: number; trimOutSec: number } => Boolean(x));
        const res = await getDesktopClient().assignSharedTakeSegments({
          projectId: workspace.project.id,
          sourceTakeId: videoTake.id,
          assignments,
        });
        if (res.workspace) useStudioStore.setState({ workspace: res.workspace });
        showToast(res.message);
        if (res.ok) onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalShell open={open} onClose={onClose} ariaLabel="长原片多切点拆分与共享" testId="long-take-split-modal">
      <div className="p-4 flex flex-col gap-3 bg-[var(--bg-surface)] text-[var(--text-primary)] max-w-lg w-full">
        <div className="flex items-center justify-between gap-2">
          <strong className="inline-flex items-center gap-1.5 text-sm">
            <Scissors className="w-4 h-4 text-[var(--accent-primary-text)]" />
            长原片多切点拆分 · {shot.title}
          </strong>
          <button type="button" onClick={onClose} className="btn-secondary h-7 px-2 text-xs">关闭</button>
        </div>

        <p className="text-[11px] text-[var(--text-secondary)]">
          当前视频有效范围 {baseIn.toFixed(2)}s – {baseOut.toFixed(2)}s（共 {span.toFixed(2)}s）。
          多镜头共享同一底层源文件（零复制省磁盘），需确认每段真实裁切位置（每段 ≥ 0.50s）。
        </p>

        <div className="grid grid-cols-2 gap-1.5 text-[11px]">
          <button
            type="button"
            onClick={() => setMode("split_subshots")}
            className={`p-2 rounded-lg border text-left cursor-pointer ${
              mode === "split_subshots"
                ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] font-medium"
                : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
            }`}
          >
            模式 A：拆为 {segments.length} 个连续子镜
            <span className="block text-[10px] opacity-80 mt-0.5">当前镜一分为多，无缝共享原片</span>
          </button>
          <button
            type="button"
            onClick={() => setMode("assign_candidates")}
            className={`p-2 rounded-lg border text-left cursor-pointer ${
              mode === "assign_candidates"
                ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] font-medium"
                : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
            }`}
          >
            模式 B：分发为后续镜头候选
            <span className="block text-[10px] opacity-80 mt-0.5">仅进候选不覆盖定稿，自动跳过锁定镜</span>
          </button>
        </div>

        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium">确认切点（秒）</span>
            <button type="button" onClick={addCutPoint} className="btn-secondary h-6 px-2 text-[10px] inline-flex items-center gap-1">
              <Plus className="w-3 h-3" /> 添加切点
            </button>
          </div>
          {cutPoints.map((pt, idx) => (
            <div key={idx} className="flex items-center gap-2 text-[11px]">
              <span className="w-14 text-[var(--text-muted)]">切点 {idx + 1}</span>
              <input
                type="number"
                step={0.1}
                min={baseIn + 0.5}
                max={baseOut - 0.5}
                value={pt}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  setCutPoints((prev) => prev.map((v, i) => (i === idx ? val : v)));
                }}
                className="w-24 h-7 px-2 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] tabular-nums"
              />
              <span className="text-[10px] text-[var(--text-muted)]">s</span>
              {cutPoints.length > 1 && (
                <button
                  type="button"
                  onClick={() => setCutPoints((prev) => prev.filter((_, i) => i !== idx))}
                  className="text-[var(--accent-danger)] p-1 cursor-pointer"
                  aria-label="删除切点"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          ))}
        </div>

        <div className="rounded-lg border border-[var(--border-subtle)] p-2.5 text-[11px] space-y-1">
          <div className="font-medium">裁切结果预览（{segments.length} 段）</div>
          {segments.map((seg, idx) => {
            const target = mode === "assign_candidates" ? followingShots[idx] : null;
            return (
              <div key={idx} className="flex items-center justify-between text-[10px] border-t border-[var(--border-subtle)]/50 pt-1">
                <span>
                  第 {idx + 1} 段：{seg.trimInSec.toFixed(2)}s → {seg.trimOutSec.toFixed(2)}s（{seg.durationSec.toFixed(2)}s）
                </span>
                <span className="text-[var(--text-muted)]">
                  {mode === "split_subshots"
                    ? idx === 0 ? "留在当前镜" : `新建子镜 ${idx + 1}`
                    : target ? (target.locked ? `${target.title}（已锁定将跳过）` : `候选 -> ${target.title}`) : "超出后续镜数量（忽略）"}
                </span>
              </div>
            );
          })}
        </div>

        {invalidSeg && <div className="text-[11px] text-[var(--accent-danger)]">存在无效切段（每段须 ≥ 0.50s 且按时间顺序排列）。</div>}
        {error && <div className="text-[11px] text-[var(--accent-danger)]">{error}</div>}

        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="btn-secondary h-8 px-3 text-xs">取消</button>
          <button
            type="button"
            data-testid="btn-confirm-long-take-split"
            disabled={busy || Boolean(invalidSeg) || !videoTake}
            onClick={() => void handleConfirm()}
            className="btn-primary h-8 px-3 text-xs disabled:opacity-40"
          >
            {busy ? "处理中…" : mode === "split_subshots" ? `确认拆为 ${segments.length} 镜` : "分发为候选版本"}
          </button>
        </div>
      </div>
    </ModalShell>
  );
}
