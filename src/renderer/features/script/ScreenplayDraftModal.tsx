import { screenplayActionLines } from "@shared/story-obligations";
import { useRef, useState } from "react";
import { buildScreenplayWritingPrompt, normalizeScreenplayDraft, screenplayAdaptationSource, SCREENPLAY_SOURCE_MAX, screenplayTargetSeconds } from "@shared/screenplay-writing";
import { isCreativeBriefOnly } from "@shared/story-intake";
import { GEMINI_DIRECTOR_WEB_URL } from "@shared/director-web-handoff";
import type { Episode } from "@shared/types/domain";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

export function ScreenplayDraftModal({ episode, style, projectId, disabled }: {
  episode: Episode; style: string; projectId: string; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState(episode);
  const original = snapshot.scriptText;
  const savedSource = snapshot.adaptationSourceText ?? null;
  const [brief, setBrief] = useState("");
  const [seconds, setSeconds] = useState(180);
  const [draft, setDraft] = useState("");
  const [draftCurrent, setDraftCurrent] = useState(false);
  const [manualReply, setManualReply] = useState("");
  const [manual, setManual] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  function invalidateDraft() {
    setDraftCurrent(false);
    setMessage("");
    setManual(false);
    setManualReply("");
  }

  function show() {
    setSnapshot(episode);
    setBrief(!episode.adaptationSourceText && (episode.contentMode === "idea" || ((!episode.contentMode || episode.contentMode === "legacy") && isCreativeBriefOnly(episode.scriptText))) ? episode.scriptText : "");
    setDraft("");
    invalidateDraft();
    setSeconds(screenplayTargetSeconds(episode.scriptText) ?? 180);
    setOpen(true);
  }

  async function withLock(task: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    try { await task(); } catch (error) {
      setMessage(error instanceof Error ? error.message : "操作没有完成，正文未改动。");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  async function ensureOriginal() {
    if (!(await flushPendingSaves())) throw new Error("请先保存当前正文。");
    const state = useStudioStore.getState();
    const active = state.activeEpisodeId ?? state.workspace?.episodes[0]?.id;
    const current = state.workspace?.episodes.find((item) => item.id === episode.id);
    if (state.workspace?.project.id !== projectId || active !== episode.id ||
        current?.scriptText !== original || (current.adaptationSourceText ?? null) !== savedSource) {
      throw new Error("分集或正文已变化，请重新打开写剧本，旧草稿未写入。");
    }
  }

  const source = screenplayAdaptationSource(snapshot);
  const sourceTooLong = source.length > SCREENPLAY_SOURCE_MAX;
  const inputReady = !sourceTooLong && (source.length > 0 || brief.trim().length >= 4) &&
    Number.isInteger(seconds) && seconds >= 15 && seconds <= 900;
  const label = episode.adaptationSourceText ? "按已保留原文重新改编" :
    screenplayAdaptationSource(episode) ? "把本集正文改成剧本" : "从创意写剧本";
  const actions = screenplayActionLines(draft);
  const thin = actions.filter((scene) => scene.beats.length < 2);

  return <>
    <button type="button" className="btn-primary w-full" disabled={disabled} data-testid="open-screenplay-draft" onClick={show}>{label}</button>
    <ModalShell open={open} onClose={() => { if (!lock.current) setOpen(false); }} ariaLabel={label}
      testId="screenplay-draft-modal" maxWidthClass="max-w-[720px]" className="max-h-[85vh] flex flex-col">
      <header className="px-5 py-3 border-b border-[var(--border-subtle)] shrink-0">
        <h2 className="text-[15px] font-semibold">{label}</h2>
        <p className="text-[12px] text-[var(--text-secondary)]">先看草稿，确认后才替换本集正文，不会改动已有镜头。</p>
      </header>
      <div className="panel-scroll px-5 py-3 flex flex-col gap-2.5 min-h-0">
        {sourceTooLong ? <p role="alert" className="text-[12px] text-[var(--text-secondary)]">
          原文超过 24000 字，请先拆成几集。不会截断原文。
        </p> : savedSource ? <details className="text-[12px] text-[var(--text-secondary)]">
          <summary className="cursor-pointer">使用首次保留的原文（{source.length} 字），不使用上一版剧本。点此查看原文</summary>
          <p className="whitespace-pre-wrap break-words select-text">{savedSource}</p>
        </details> : source && <p className="text-[12px] text-[var(--text-secondary)]">
          将用本集正文（{source.length} 字）改编。采用草稿时，会单独保留这份原文。
        </p>}
        <label className="text-[12px]">创意或改编要求
          <textarea aria-label="创意或改编要求" data-testid="screenplay-brief" value={brief} maxLength={8000} rows={3}
            className="mt-1 block w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2"
            disabled={busy} onChange={(event) => { setBrief(event.target.value); invalidateDraft(); }}
            placeholder="谁在哪里遇到什么？希望故事停在哪里？" />
        </label>
        <label className="text-[12px] flex items-center gap-2">目标片长
          <input aria-label="目标片长，秒" type="number" min={15} max={900} value={seconds} disabled={busy}
            onChange={(event) => { setSeconds(event.target.valueAsNumber || 0); invalidateDraft(); }}
            className="w-20 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2 py-1" /> 秒
        </label>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-primary" disabled={!inputReady || busy} data-testid="generate-screenplay-draft"
            onClick={() => void withLock(async () => {
              invalidateDraft();
              await ensureOriginal();
              const result = await getDesktopClient().proposeScreenplayDraft({
                projectId, episodeId: episode.id, expectedScriptText: original, brief, targetSec: seconds, adaptEpisodeText: Boolean(source),
                expectedAdaptationSourceText: savedSource,
              });
              await ensureOriginal();
              if (result.ok && result.scriptText) {
                setDraft(result.scriptText);
                setDraftCurrent(true);
              }
              setMessage(result.message);
            })}>{busy ? "处理中…" : "用已配置模型写草稿"}</button>
          <button type="button" className="btn-secondary" disabled={!inputReady || busy}
            onClick={() => void withLock(async () => {
              invalidateDraft();
              await ensureOriginal();
              await navigator.clipboard.writeText(buildScreenplayWritingPrompt(brief, seconds, style, source));
              setManual(true);
              const result = await getDesktopClient().openExternalUrl(GEMINI_DIRECTOR_WEB_URL);
              setMessage(result.ok ? "创作指令已复制。请在 Gemini 网页发送，再把完整剧本贴回。" : "指令已复制。请自行打开 Gemini 网页发送，再贴回完整剧本。");
            })}>用 Google 网页写（免 API）</button>
        </div>
        {manual && <label className="text-[12px]">粘贴网页剧本
          <textarea aria-label="粘贴网页剧本" rows={4} className="mt-1 block w-full border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2"
            value={manualReply} maxLength={33000} disabled={busy} onChange={(event) => {
              setManualReply(event.target.value);
              setDraftCurrent(false);
              setMessage("");
            }} />
          <button type="button" className="btn-secondary mt-1" disabled={!inputReady || !manualReply.trim() || busy}
            onClick={() => void withLock(async () => {
              setDraftCurrent(false);
              await ensureOriginal();
              setDraft(normalizeScreenplayDraft(manualReply, brief, seconds));
              setDraftCurrent(true);
            })}>预览网页草稿</button>
        </label>}
        {(draft || draftCurrent) && <label className="text-[12px]">
          {draftCurrent ? "剧本草稿" : "上次草稿（仅供复制，请重新生成或预览后再采用）"}
          <textarea aria-label="剧本草稿" data-testid="screenplay-preview" rows={7} value={draft}
            maxLength={33000} readOnly={!draftCurrent} disabled={busy} onChange={(event) => setDraft(event.target.value)}
            className="mt-1 block w-full border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2" />
        </label>}
        {draftCurrent && draft && <details className="text-[12px] text-[var(--text-secondary)] break-words">
          <summary className="cursor-pointer">
            核对行动线：{thin.length ? `${thin.length} 场不足两段必拍，看看有没有跳过人物的选择` : "看得出人物为什么这样做、结果如何吗？"}
          </summary>
          <p>按剧本顺序列出必拍段。纯转场无需补戏，拆镜后会再核对。</p>
          {actions.map(({ title, beats }, index) => <p key={index}><strong>{title}</strong>：{beats.join(" → ") || "未标必拍段"}</p>)}
        </details>}
        {message && <p role="status" className="text-[12px] text-[var(--text-secondary)]">{message}</p>}
      </div>
      <footer className="flex justify-end gap-2 px-5 py-3 border-t border-[var(--border-subtle)] shrink-0">
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => setOpen(false)}>取消</button>
        {draftCurrent && draft.trim() && <button type="button" className="btn-primary" data-testid="apply-screenplay-draft" disabled={!inputReady || busy}
          onClick={() => void withLock(async () => {
            await ensureOriginal();
            const text = normalizeScreenplayDraft(draft, brief, seconds);
            const updated = await getDesktopClient().updateEpisode({
              projectId, episodeId: episode.id, scriptText: text, expectedScriptText: original, contentMode: "script",
              adoptAdaptation: source ? { expectedSourceText: savedSource } : undefined,
            });
            useStudioStore.setState((state) => {
              const workspace = state.workspace;
              return workspace?.project.id === projectId ? {
                workspace: { ...workspace, episodes: workspace.episodes.map((ep) => ep.id === updated.id ? { ...ep, ...updated } : ep) },
                saveState: "saved",
              } : {};
            });
            setOpen(false);
          })}>采用草稿并写入本集</button>}
      </footer>
    </ModalShell>
  </>;
}
