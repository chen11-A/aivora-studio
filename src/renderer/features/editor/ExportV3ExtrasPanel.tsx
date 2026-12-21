import { useState } from "react";
import { Copy, Download, FileOutput, Languages, Shield, Volume2 } from "lucide-react";
import type { TranslatedCue } from "@shared/types/v3-ipc";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

function fmtSrtClock(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = String(Math.floor(ms / 3_600_000)).padStart(2, "0");
  const m = String(Math.floor((ms % 3_600_000) / 60_000)).padStart(2, "0");
  const s = String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0");
  const r = String(ms % 1000).padStart(3, "0");
  return `${h}:${m}:${s},${r}`;
}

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
  const shots = useStudioStore((s) => s.workspace?.shots ?? []);
  const [busy, setBusy] = useState<string | null>(null);
  const [targetLang, setTargetLang] = useState("English");
  const [cues, setCues] = useState<TranslatedCue[] | null>(null);

  async function handleExportJianying() {
    setBusy("jy");
    try {
      const res = await getDesktopClient().exportJianyingDraft({ projectId, episodeId });
      showToast(res.message);
    } finally {
      setBusy(null);
    }
  }

  async function handleTranslate() {
    setBusy("tr");
    try {
      const res = await getDesktopClient().translateEpisodeSubtitles({ projectId, episodeId, targetLang });
      if (res.ok && res.cues) setCues(res.cues);
      showToast(res.message);
    } finally {
      setBusy(null);
    }
  }

  function buildTranslatedSrt(items: TranslatedCue[]): string {
    const epShots = shots.filter((s) => s.episodeId === episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
    const windows = new Map<string, { start: number; end: number }>();
    let cursor = 0;
    for (const sh of epShots) {
      windows.set(sh.id, { start: cursor, end: cursor + Math.max(0.5, sh.durationSec) });
      cursor += Math.max(0.5, sh.durationSec);
    }
    return items
      .map((c, idx) => {
        const w = windows.get(c.shotId) ?? { start: idx * 3, end: idx * 3 + 2.8 };
        return `${idx + 1}\n${fmtSrtClock(w.start)} --> ${fmtSrtClock(w.end)}\n${c.translated}\n`;
      })
      .join("\n");
  }

  function handleDownloadSrt() {
    if (!cues || cues.length === 0) return;
    const blob = new Blob([buildTranslatedSrt(cues)], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `aivora_${episodeId.slice(-6)}_${targetLang}.srt`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已下载 ${targetLang} 译制 SRT 字幕（${cues.length} 条）`);
  }

  async function handleCopyBilingual() {
    if (!cues || cues.length === 0) return;
    const text = cues.map((c, i) => `${i + 1}. [${c.speaker || "旁白"}] ${c.original}\n   -> ${c.translated}`).join("\n");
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
        <select value={targetLang} onChange={(e) => setTargetLang(e.target.value)} className="aivora-input !py-1 !px-2 !text-[11px]">
          <option value="English">英语 (EN)</option>
          <option value="Japanese">日语 (JA)</option>
          <option value="Korean">韩语 (KO)</option>
          <option value="Spanish">西班牙语 (ES)</option>
        </select>
        <button type="button" disabled={busy !== null} onClick={() => void handleTranslate()} className="btn-secondary !py-1 !px-2.5">
          <Languages className="w-3.5 h-3.5" /> {busy === "tr" ? "译制中…" : "出海译制字幕"}
        </button>
        {cues && cues.length > 0 && (
          <>
            <button type="button" onClick={handleDownloadSrt} className="btn-secondary !py-1 !px-2">
              <Download className="w-3 h-3" /> 下载 .srt ({cues.length})
            </button>
            <button type="button" onClick={() => void handleCopyBilingual()} className="btn-secondary !py-1 !px-2">
              <Copy className="w-3 h-3" /> 复制双语稿
            </button>
          </>
        )}
      </div>
    </div>
  );
}
