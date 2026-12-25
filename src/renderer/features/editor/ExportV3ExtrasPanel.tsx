import { useRef, useState } from "react";
import { Copy, Download, FileOutput, Languages, Shield, Volume2 } from "lucide-react";
import type { TranslatedCue } from "@shared/types/v3-ipc";
import type { AuxiliaryActionPreview } from "@shared/types/auxiliary-approval";
import { previewTimelineSnapshotKey } from "@shared/preview-timeline";
import { buildTranslatedSrt } from "@shared/translated-srt";
import { AuxiliaryApprovalCard } from "../../components/AuxiliaryApprovalCard";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

export function ExportV3ExtrasPanel({
  projectId,
  episodeId,
  aigcLabeling,
  autoRoomTone,
  onToggleAigc,
  onToggleRoomTone,
}: {
  projectId: string;
  episodeId: string;
  aigcLabeling: boolean;
  autoRoomTone: boolean;
  onToggleAigc: (v: boolean) => void;
  onToggleRoomTone: (v: boolean) => void;
}) {
  const showToast = useStudioStore((s) => s.showToast);
  const workspace = useStudioStore((s) => s.workspace);
  const setModelCenterOpen = useStudioStore((s) => s.setModelCenterOpen);
  const [busy, setBusy] = useState<string | null>(null);
  const [targetLang, setTargetLang] = useState("English");
  const [result, setResult] = useState<{ key: string; language: string; cues: TranslatedCue[]; missing: string[]; timingVerified: boolean } | null>(null);
  const [approval, setApproval] = useState<{ preview: AuxiliaryActionPreview; key: string; language: string; cueIds?: string[] } | null>(null);
  const [problem, setProblem] = useState("");
  const sourceKey = workspace?.project.id === projectId ? previewTimelineSnapshotKey(workspace, episodeId) : "";
  const currentKey = useRef(sourceKey); currentKey.current = sourceKey;
  const currentLanguage = useRef(targetLang); currentLanguage.current = targetLang;
  const cues = result?.key === sourceKey && result.language === targetLang ? result.cues : null;
  const missingCueIds = [...new Set([...(cues && result ? result.missing : []), ...(cues ?? []).filter((cue) => !cue.translated.trim()).map((cue) => cue.cueId)])];
  const srtReady = Boolean(cues?.length && result?.timingVerified && !missingCueIds.length && new Set(cues.map((cue) => cue.cueId)).size === cues.length && cues.every((cue) => cue.cueId && typeof cue.startSec === "number" && Number.isFinite(cue.startSec) && cue.startSec >= 0 && typeof cue.endSec === "number" && Number.isFinite(cue.endSec) && cue.endSec > cue.startSec));

  async function handleExportJianying() {
    setBusy("jy");
    try {
      const res = await getDesktopClient().exportJianyingDraft({ projectId, episodeId });
      showToast(res.message);
    } finally {
      setBusy(null);
    }
  }

  async function prepareTranslate(cueIds?: string[]) {
    const key = sourceKey, language = targetLang;
    if (!key) return;
    setBusy("prepare-tr");
    setProblem("");
    try {
      const res = await getDesktopClient().prepareAuxiliaryAction({ kind: "translation", projectId, episodeId, targetLang: language, ...(cueIds ? { cueIds } : {}) });
      if (currentKey.current !== key || currentLanguage.current !== language) return;
      if (res.ok) setApproval({ preview: res.preview, key, language, cueIds }); else { setProblem(res.message); showToast(res.message); }
    } catch (error) { const message = error instanceof Error ? error.message : String(error); setProblem(message); showToast(message); }
    finally { setBusy(null); }
  }

  async function handleTranslate(confirmed: NonNullable<typeof approval>) {
    setBusy("tr");
    try {
      const res = await getDesktopClient().translateEpisodeSubtitles({ projectId, episodeId, targetLang: confirmed.language, ...(confirmed.cueIds ? { cueIds: confirmed.cueIds } : {}), approvalId: confirmed.preview.approvalId });
      if (currentKey.current !== confirmed.key || currentLanguage.current !== confirmed.language) return;
      const message = !res.ok && /UNKNOWN/.test(res.message) ? "相同翻译请求存在费用待核实的账本记录，已阻止重复发送。" : res.message;
      if (!res.ok) setProblem(message);
      if (res.ok && res.cues) setResult((old) => {
        const replaced = new Set(confirmed.cueIds ?? []);
        const preserved = confirmed.cueIds && old?.key === confirmed.key && old.language === confirmed.language ? old.cues.filter((cue) => !replaced.has(cue.cueId)) : [];
        const priorMissing = confirmed.cueIds && old?.key === confirmed.key && old.language === confirmed.language ? old.missing.filter((id) => !replaced.has(id)) : [];
        return { key: confirmed.key, language: confirmed.language, cues: [...preserved, ...res.cues!].sort((a, b) => a.orderIndex - b.orderIndex), missing: [...new Set([...priorMissing, ...(res.missingCueIds ?? [])])], timingVerified: res.timingSnapshotKey === confirmed.key && (!confirmed.cueIds || Boolean(old?.timingVerified)) };
      });
      showToast(message);
    } catch (error) { showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  function handleDownloadSrt() {
    if (!cues || !srtReady) return;
    const url = URL.createObjectURL(new Blob([buildTranslatedSrt(cues)], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a"); link.href = url; link.download = `aivora_${episodeId.slice(-6)}_${targetLang}.srt`; link.click(); URL.revokeObjectURL(url);
    showToast(`已下载 ${cues.length} 条译制字幕，请复核成片。`);
  }

  async function handleCopyBilingual() {
    if (!cues || cues.length === 0) return;
    const text = cues.map((c, i) => `${i + 1}. [${c.speaker || "旁白"}] ${c.original}\n   -> ${c.translated || "[缺失，待补译]"}`).join("\n");
    await navigator.clipboard.writeText(text);
    showToast(`已复制 ${cues.length} 条双语对照台词`);
  }

  return (
    <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3 flex flex-col gap-2 text-[11px]">
      <div className="flex flex-wrap items-center gap-3 text-[var(--text-secondary)]">
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" checked={aigcLabeling} onChange={(e) => onToggleAigc(e.target.checked)} />
          <Shield className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
          <span>2026 AIGC 双重标识（角标+元数据）</span>
        </label>
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" checked={autoRoomTone} onChange={(e) => onToggleRoomTone(e.target.checked)} />
          <Volume2 className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
          <span>自动环境底噪连续铺底（防切镜死寂）</span>
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-[var(--border-subtle)]">
        <button type="button" disabled={busy !== null} onClick={() => void handleExportJianying()} className="btn-secondary !py-1 !px-2.5">
          <FileOutput className="w-3.5 h-3.5" /> {busy === "jy" ? "导出中…" : "导出剪映草稿包"}
        </button>
        <select value={targetLang} onChange={(e) => { setTargetLang(e.target.value); setApproval(null); }} className="aivora-input !py-1 !px-2 !text-[11px]">
          <option value="English">英语 (EN)</option>
          <option value="Japanese">日语 (JA)</option>
          <option value="Korean">韩语 (KO)</option>
          <option value="Spanish">西班牙语 (ES)</option>
        </select>
        <button type="button" disabled={busy !== null || !sourceKey} onClick={() => void prepareTranslate()} className="btn-secondary !py-1 !px-2.5">
          <Languages className="w-3.5 h-3.5" /> {busy === "tr" ? "译制中…" : "出海译制字幕"}
        </button>
        {cues && missingCueIds.length > 0 && <button type="button" disabled={busy !== null} onClick={() => void prepareTranslate(missingCueIds)} className="btn-secondary !py-1 !px-2">补译缺失 {missingCueIds.length} 条</button>}
        {cues && cues.length > 0 && (
          <>
            <button type="button" disabled={!srtReady} onClick={handleDownloadSrt} className="btn-secondary !py-1 !px-2"><Download className="w-3 h-3" /> 下载 .srt ({cues.length})</button>
            <button type="button" onClick={() => void handleCopyBilingual()} className="btn-secondary !py-1 !px-2">
              <Copy className="w-3 h-3" /> 复制双语稿
            </button>
          </>
        )}
      </div>
      {approval && <AuxiliaryApprovalCard preview={approval.preview} disabled={busy !== null || approval.key !== sourceKey || approval.language !== targetLang} onCancel={() => setApproval(null)} onConfirm={() => { const selected = approval; setApproval(null); void handleTranslate(selected); }} />}
      {problem && <div role="alert">{problem}{/UNKNOWN|待核实/.test(problem) && <> 本次翻译的费用仍未知，请先向服务商核对；可在模型中心查看项目预算。当前不提供自动清账或自动重发。<button type="button" onClick={() => setModelCenterOpen(true)}>查看项目预算</button></>}</div>}
      {cues && <div role="status">{missingCueIds.length ? `缺失 ${missingCueIds.length} 条，待补译。` : cues.length ? `已返回 ${cues.length} 条译文。` : "未返回译文，请重新检查。"} {srtReady ? "已绑定当前最终时间快照，请复核成片。" : "字幕不完整或最终时间不可核验，SRT 导出暂不可用。"}</div>}
    </div>
  );
}
