import { captureWorkspaceReply } from "../../store/studio-session";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  EyeOff,
  Play,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Wrench,
} from "lucide-react";
import {
  describeAstraAccessMode,
  type AstraAppliedChange,
  type AstraLocalTool,
  type AstraLocalToolResult,
  type AstraMediaAccessMode,
  type AstraToolSuggestionTurn,
} from "../../../shared/types/astra-local-tools";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

function formatToolLabel(tool: AstraLocalTool): string {
  switch (tool.kind) {
    case "read_current_shot":
      return "本地读取当前镜文字与选版元数据";
    case "show_keyframe":
      return `本地抽取关键帧（${tool.edge === "first" ? "首帧" : "尾帧"}，仅本机查看）`;
    case "preview_timeline":
      return "本地读取整集时间轴与素材时长";
    case "preview_cut":
      return `本地 FFmpeg 试排裁切（${tool.trimInSec}–${tool.trimOutSec} 秒）`;
    case "adjust_speed":
      return `本地 FFmpeg 试排调速（${tool.playbackRate}x）`;
    case "add_subtitle":
      return `本地 FFmpeg 试排加字幕（「${tool.subtitle.slice(0, 24)}」）`;
    case "render_preview":
      return `本地 FFmpeg 生成预览（${tool.scope === "seam" ? "接缝试片" : "单镜预览"}）`;
  }
}

export function AstraLocalToolsPanel({
  projectId: propProjectId,
  shotId: propShotId,
  initialTurn,
}: {
  projectId?: string;
  shotId?: string;
  initialTurn?: AstraToolSuggestionTurn;
}) {
  const reply = captureWorkspaceReply();
  const workspace = useStudioStore((s) => s.workspace);
  const storeShotId = useStudioStore((s) => s.activeShotId);
  const projectId = propProjectId ?? initialTurn?.projectId ?? workspace?.project.id ?? "";
  const shotId = propShotId ?? initialTurn?.shotId ?? storeShotId ?? workspace?.shots[0]?.id ?? "";

  const [accessMode, setAccessMode] = useState<AstraMediaAccessMode>("description_only");
  const [visualConsentGranted, setVisualConsentGranted] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [turns, setTurns] = useState<AstraToolSuggestionTurn[]>(initialTurn ? [initialTurn] : []);
  const [activeTurnId, setActiveTurnId] = useState<string>(initialTurn?.id ?? "");
  const [result, setResult] = useState<AstraLocalToolResult | null>(null);
  const [changes, setChanges] = useState<AstraAppliedChange[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const mounted = useRef(true);

  const activeTurn = turns.find((t) => t.id === activeTurnId) ?? turns[0] ?? null;

  const loadTurns = useCallback(async () => {
    if (!projectId || !shotId || initialTurn) return;
    try {
      const list = await getDesktopClient().listAstraSuggestionTurns({ projectId, shotId });
      if (!mounted.current) return;
      setTurns(list);
      if (list[0] && !activeTurnId) {
        setActiveTurnId(list[0].id);
      }
    } catch {
      // ignore initial preview load errors
    }
  }, [projectId, shotId, initialTurn, activeTurnId]);

  useEffect(() => {
    mounted.current = true;
    void loadTurns();
    return () => {
      mounted.current = false;
    };
  }, [loadTurns]);

  useEffect(() => {
    if (!projectId || !activeTurn?.id) {
      setChanges([]);
      return;
    }
    let alive = true;
    void getDesktopClient()
      .listAstraLocalChanges({ projectId, turnId: activeTurn.id })
      .then((rows) => {
        if (alive && mounted.current) setChanges(rows);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [projectId, activeTurn?.id]);

  const handleSuggest = async () => {
    if (!projectId || !shotId || !instruction.trim()) return;
    setBusy(true);
    setError("");
    setStatusMessage("");
    setResult(null);
    try {
      if (!(await flushPendingSaves())) {
        throw new Error("请先完成当前作品保存。");
      }
      const turn = await getDesktopClient().suggestAstraLocalTools({
        projectId,
        shotId,
        instruction: instruction.trim(),
        mediaAccessMode: accessMode,
        visualConsentGranted: accessMode === "description_only" ? false : visualConsentGranted,
      });
      if (!mounted.current) return;
      setTurns((prev) => [turn, ...prev.filter((item) => item.id !== turn.id)]);
      setActiveTurnId(turn.id);
      setInstruction("");
      setStatusMessage(
        `已生成 ${turn.tools.length} 项结构化本地工具建议（${turn.outboundAudit.note}）。每项需单独点击同意执行。`,
      );
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const handleRunTool = async (toolIndex: number) => {
    if (!projectId || !shotId || !activeTurn) return;
    setBusy(true);
    setError("");
    setStatusMessage("");
    setResult(null);
    try {
      if (!(await flushPendingSaves())) {
        throw new Error("请先完成当前作品保存。");
      }
      const res = await getDesktopClient().runAstraLocalTool({
        projectId,
        shotId,
        turnId: activeTurn.id,
        toolIndex,
        consentGranted: true,
      });
      if (mounted.current) {
        setResult(res);
        setStatusMessage(res.message);
      }
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const handleApply = async () => {
    if (!projectId || !shotId || !activeTurn || !result?.approvalId) return;
    setBusy(true);
    setError("");
    try {
      if (!(await flushPendingSaves())) {
        throw new Error("请先完成当前作品保存。");
      }
      const applied = await getDesktopClient().applyAstraLocalChange({
        projectId,
        shotId,
        turnId: activeTurn.id,
        approvalId: result.approvalId,
      });
      if (mounted.current) {
        if (!reply.apply(applied.workspace)) return;
        setResult(null);
        setChanges((prev) => [
          {
            id: applied.changeId,
            shotId,
            createdAt: new Date().toISOString(),
            preview: result.diff ?? [],
          },
          ...prev,
        ]);
        setStatusMessage("已采纳本地工具变更并记录撤销快照。");
      }
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const handleUndo = async (changeId: string) => {
    if (!projectId || !activeTurn) return;
    setBusy(true);
    setError("");
    try {
      if (!(await flushPendingSaves())) {
        throw new Error("请先完成当前作品保存。");
      }
      const ws = await getDesktopClient().undoAstraLocalChange({
        projectId,
        turnId: activeTurn.id,
        changeId,
      });
      if (mounted.current) {
        if (!reply.apply(ws)) return;
        setChanges((prev) => prev.filter((item) => item.id !== changeId));
        setStatusMessage("已安全撤销本地工具变更。");
      }
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (!projectId || !shotId) {
    return <p className="text-[12px] text-[var(--text-muted)]">请先打开作品并选中镜头。</p>;
  }

  return (
    <div className="space-y-3 text-[12px]" data-testid="astra-local-tools">
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <Wrench className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
          <span>Astra 本地工具受控循环（零隐含出网）</span>
        </div>
        <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
          本地规划不出网。需要模型建议时，在当前镜头的导演助手纯文字问答中以「Astra本地工具：」开头提问，单独确认外发后回到这里。每项修改先本地试排，核对差异后才能采纳，素材未变化时可撤销。
        </p>

        {/* Explicit media access mode control */}
        <div className="space-y-1.5 pt-1">
          <div className="text-[11px] font-medium text-[var(--text-secondary)]">
            模型媒体访问边界
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="模型媒体访问模式">
            {(
              [
                ["description_only", "仅读取文字描述"],
                ["authorized_still_frames", "静帧访问（需授权）"],
                ["authorized_full_video", "整段视频（需授权）"],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                data-testid={`astra-mode-${mode}`}
                aria-pressed={accessMode === mode}
                onClick={() => {
                  setAccessMode(mode);
                  if (mode === "description_only") setVisualConsentGranted(false);
                }}
                className={accessMode === mode ? "btn-primary text-[11px]" : "btn-secondary text-[11px]"}
              >
                {label}
              </button>
            ))}
          </div>

          {accessMode !== "description_only" && (
            <label className="flex items-center gap-2 text-[11px] text-[var(--accent-amber-text)] pt-1">
              <input
                type="checkbox"
                data-testid="astra-visual-consent-checkbox"
                checked={visualConsentGranted}
                onChange={(e) => setVisualConsentGranted(e.target.checked)}
              />
              <span>我明确授权本次访问「{describeAstraAccessMode(accessMode)}」（仅限本地，不外发）</span>
            </label>
          )}
        </div>

        {/* Instruction input to create a structured suggestion turn */}
        {!initialTurn && (
          <div className="flex flex-col sm:flex-row gap-2 pt-1">
            <input
              type="text"
              aria-label="Astra 本地制作意图"
              placeholder="例如「原片 25fps 仅去尾 15 帧」或「成片仅去尾 15 帧」"
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              className="flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-base)] px-2.5 py-1.5 text-[12px]"
            />
            <button
              type="button"
              data-testid="btn-astra-suggest"
              className="btn-primary text-[11px] shrink-0"
              disabled={busy || !instruction.trim()}
              onClick={() => void handleSuggest()}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>生成本地工具建议</span>
            </button>
          </div>
        )}
      </div>

      {/* Active suggestion turn */}
      {activeTurn && (
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2.5">
          {turns.length > 1 && <select aria-label="试排建议记录" disabled={busy} value={activeTurn.id}
            className="input-field w-full" onChange={event => {
              setActiveTurnId(event.target.value); setResult(null); setChanges([]); setStatusMessage(""); setError("");
            }}>
            {turns.map(turn => <option key={turn.id} value={turn.id}>
              {turn.outboundAudit.outboundNetworkUsed ? "导演助手" : "本地"} · {turn.instruction.slice(0, 48)}
            </option>)}
          </select>}
          {activeTurn.outboundAudit.outboundNetworkUsed && <p>{activeTurn.outboundAudit.modelLabel} · {activeTurn.outboundAudit.note}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="inline-flex items-center gap-1 font-medium text-[var(--text-primary)]">
              {activeTurn.outboundAudit.sentImageCount === 0 &&
              activeTurn.outboundAudit.sentVideoCount === 0 ? (
                <EyeOff className="w-3.5 h-3.5 text-[var(--accent-success-text)]" />
              ) : (
                <ShieldCheck className="w-3.5 h-3.5 text-[var(--accent-amber-text)]" />
              )}
              <span>{describeAstraAccessMode(activeTurn.outboundAudit.accessMode)}
                {activeTurn.outboundAudit.accessMode === "description_only" &&
                  activeTurn.outboundAudit.sentImageCount === 0 && activeTurn.outboundAudit.sentVideoCount === 0 &&
                  " · 本次文本模型看不到画面"}
              </span>
            </span>
            <span className="text-[10px] text-[var(--text-muted)]" data-testid="astra-outbound-audit">
              本地准备 {activeTurn.outboundAudit.preparedMediaSha256s?.length ?? 0} 项 · 图片外发 {activeTurn.outboundAudit.sentImageCount} · 视频外发{" "}
              {activeTurn.outboundAudit.sentVideoCount} · 出网{" "}
              {activeTurn.outboundAudit.outboundNetworkUsed ? "是" : "否"}
            </span>
          </div>

          {activeTurn.answer && (
            <p className="text-[11px] text-[var(--text-secondary)]">{activeTurn.answer}</p>
          )}

          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">
              逐项征得同意后执行（不会自动运行）：
            </div>
            <div className="flex flex-wrap gap-1.5">
              {activeTurn.tools.map((tool, index) => (
                <button
                  key={`${tool.kind}-${index}`}
                  type="button"
                  data-testid={`btn-astra-run-tool-${index}`}
                  disabled={busy}
                  onClick={() => void handleRunTool(index)}
                  className="btn-secondary text-[11px]"
                >
                  <Play className="w-3 h-3 shrink-0" />
                  <span>同意并执行：{formatToolLabel(tool)}</span>
                </button>
              ))}
            </div>
          </div>

          {result && (
            <div
              className="rounded-md border border-[var(--accent-primary-border)] bg-[var(--bg-base)] p-2.5 space-y-2"
              data-testid="astra-tool-result"
            >
              <p role="status" className="text-[11px] font-medium text-[var(--text-primary)]">
                {result.message}
              </p>

              {result.mediaPath &&
                (result.mediaKind === "image" || result.kind === "show_keyframe" ? (
                  <img
                    alt="本地关键帧，未发送模型"
                    src={getDesktopClient().mediaUrl(projectId, result.mediaPath)}
                    className="max-h-56 rounded border border-[var(--border-subtle)]"
                  />
                ) : (
                  <video
                    controls
                    src={getDesktopClient().mediaUrl(projectId, result.mediaPath)}
                    className="w-full max-h-56 rounded border border-[var(--border-subtle)] bg-black"
                  />
                ))}

              {result.diff && result.diff.length > 0 && (
                <div className="space-y-1 text-[11px]" data-testid="astra-tool-diff">
                  <div className="font-medium text-[var(--text-secondary)]">变更前后差异：</div>
                  {result.diff.map((entry) =>
                    entry.fields.map((f) => (
                      <div
                        key={`${entry.id}-${f.field}`}
                        className="rounded bg-[var(--bg-elevated)] px-2 py-1 font-mono text-[10px]"
                      >
                        {f.field}: {JSON.stringify(f.before)} → {JSON.stringify(f.after)}
                      </div>
                    )),
                  )}
                </div>
              )}

              {result.text && (
                <details open={!result.diff?.length}>
                  <summary className="cursor-pointer text-[11px] text-[var(--text-secondary)]">
                    本地执行详情与时间轴数据
                  </summary>
                  <pre className="mt-1 whitespace-pre-wrap break-all max-h-40 overflow-auto rounded bg-[var(--bg-elevated)] p-2 text-[10px]">
                    {result.text}
                  </pre>
                </details>
              )}

              {result.approvalId && result.subtitleNotice && (
                <p role="alert" className="text-xs text-[var(--accent-amber-text)]">{result.subtitleNotice}</p>
              )}
              {result.approvalId && (
                <button
                  type="button"
                  data-testid="btn-astra-apply-change"
                  disabled={busy}
                  onClick={() => void handleApply()}
                  className="btn-primary text-[11px]"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>确认差异并采纳此变更</span>
                </button>
              )}
            </div>
          )}

          {changes.length > 0 && (
            <div className="pt-2 border-t border-[var(--border-subtle)] space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                已采纳的本地工具变更（可随时撤销）：
              </div>
              <div className="flex flex-wrap gap-1.5">
                {changes.map((change) => (
                  <button
                    key={change.id}
                    type="button"
                    data-testid={`btn-astra-undo-${change.id}`}
                    disabled={busy}
                    onClick={() => void handleUndo(change.id)}
                    className="btn-secondary text-[11px]"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>撤销变更（{change.createdAt.slice(0, 19).replace("T", " ")}）</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {statusMessage && !result && (
        <p role="status" className="text-[11px] text-[var(--accent-success-text)]">
          {statusMessage}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[11px] text-[var(--accent-danger-text)]">
          {error}
        </p>
      )}
    </div>
  );
}
