import { useRef, useState } from "react";
import { GEMINI_DIRECTOR_WEB_URL, MAX_WEB_DIRECTOR_REPLY } from "@shared/director-web-handoff";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

export function GeminiDirectorHandoff(props: {
  projectId: string;
  episodeId: string;
  disabled: boolean;
  softTargetShotsPerScene: number;
}) {
  const { projectId, episodeId, disabled, softTargetShotsPerScene } = props;
  const [open, setOpen] = useState(false);
  const [handoff, setHandoff] = useState<{ ticket: string; prompt: string }>();
  const [reply, setReply] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const proposal = useAiGenerationStore((s) => s.directorProposal);
  const label = "用 Gemini 网页拆镜";

  function isCurrent() {
    const state = useStudioStore.getState();
    return state.workspace?.project.id === projectId &&
      (state.activeEpisodeId ?? state.workspace.episodes[0]?.id) === episodeId;
  }

  async function run(task: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await task();
    } catch {
      setError("操作未完成，请重试。当前剧本和镜头没改动。");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  async function flushCurrent() {
    if (!(await flushPendingSaves())) {
      setError("剧本未保存，请先重试保存。");
      return false;
    }
    return isCurrent();
  }

  async function openGemini() {
    const client = getDesktopClient();
    if (!(await flushCurrent())) return;
    const result = await client.proposeDirectorSplit({
      projectId,
      episodeId,
      softTargetShotsPerScene,
      webHandoff: { kind: "prepare" },
    });
    if (!isCurrent()) return;
    if (!result.ok || !result.webHandoff) {
      setError(result.message);
      return;
    }
    setHandoff(result.webHandoff);
    setReply("");
    try {
      await navigator.clipboard.writeText(result.webHandoff.prompt);
    } catch {
      setError("无法自动复制，请展开指令并手动复制。");
    }
    const browser = await client.openExternalUrl(GEMINI_DIRECTOR_WEB_URL);
    if (!browser.ok) setError("无法打开浏览器，请手动打开 gemini.google.com。");
  }

  async function importReply() {
    if (!handoff || !(await flushCurrent())) return;
    const result = await getDesktopClient().proposeDirectorSplit({
      projectId,
      episodeId,
      webHandoff: { kind: "import", ticket: handoff.ticket, reply },
    });
    if (!isCurrent()) return;
    const imported = result.proposal;
    if (!result.ok || !imported) {
      setError(result.message);
      return;
    }
    if (useAiGenerationStore.getState().directorProposal) {
      setError("另有提案正在预览，请先处理它。当前镜头未改动。");
      return;
    }
    useAiGenerationStore.setState({
      directorProposal: imported,
      directorProposalTarget: {
        projectId,
        episodeId,
        episodeTitle: imported.targetEpisodeTitle ?? "当前分集",
      },
      directorApplyError: null,
    });
    setOpen(false);
    setHandoff(undefined);
    setReply("");
  }

  return (
    <>
      <button type="button" className="btn-secondary w-full" disabled={disabled || Boolean(proposal)}
        onClick={() => setOpen(true)}>{label}（免 API）</button>
      {open && <ModalShell open={open} onClose={() => setOpen(false)} disableClose={busy} ariaLabel={label}>
        <div className="max-h-[85vh] overflow-y-auto space-y-3 p-4">
          <h2 className="text-base font-semibold">{label}</h2>
          <p className="text-sm">在系统浏览器登录 Google，用 Gemini 网页额度生成。软件不会读取账号或自动发送剧本。</p>
          <p className="text-sm">复制指令后，在 Gemini 网页手动发送。指令含本集剧本及角色、场景名称；回复贴回来只生成待审提案。</p>
          <button type="button" className="btn-secondary" disabled={busy}
            onClick={() => void run(openGemini)}>{handoff ? "重新复制并打开 Gemini" : "复制指令并打开 Gemini"}</button>
          {handoff && <>
            <details>
              <summary className="cursor-pointer text-sm">查看或手动复制指令</summary>
              <textarea aria-label="拆镜指令" readOnly value={handoff.prompt}
                className="aivora-input mt-2 h-24 w-full resize-y" />
            </details>
            <label className="block text-sm">
              粘贴 Gemini 的完整回复
              <textarea value={reply} maxLength={MAX_WEB_DIRECTOR_REPLY} onChange={(e) => setReply(e.target.value)}
                className="aivora-input mt-1 h-28 w-full resize-y" />
            </label>
          </>}
          {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" disabled={busy} onClick={() => setOpen(false)}>关闭</button>
            <button type="button" className="btn-primary" disabled={busy || !handoff || !reply.trim()}
              onClick={() => void run(importReply)}>预览拆镜提案</button>
          </div>
        </div>
      </ModalShell>}
    </>
  );
}
