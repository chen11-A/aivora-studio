import { captureWorkspaceReply } from "../../store/studio-session";
import { useRef, useState } from "react";
import { Copy, Download, FileOutput, Languages, Shield, Volume2 } from "lucide-react";
import { previewTimelineSnapshotKey } from "@shared/preview-timeline";
import {
  buildTranslatedSrt,
  isTranslatedSrtReady,
  type TimedTranslatedCue,
} from "@shared/translated-srt";
import type { AuxiliaryActionPreview } from "@shared/types/auxiliary-approval";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";
import { AuxiliaryApprovalCard } from "./ExportV3ExtrasPanelApprovalCard";

export function ExportV3ExtrasPanel({
  projectId,
  episodeId,
  aigcLabeling,
  aigcLabelText = "AI生成",
  autoRoomTone,
  onToggleAigc,
  onChangeAigcLabelText,
  onToggleRoomTone,
}: {
  projectId: string;
  episodeId: string;
  aigcLabeling: boolean;
  aigcLabelText?: string;
  autoRoomTone: boolean;
  onToggleAigc: (v: boolean) => void;
  onChangeAigcLabelText?: (v: string) => void;
  onToggleRoomTone: (v: boolean) => void;
}) {
  const showToast = useStudioStore((s) => s.showToast);
  const workspace = useStudioStore((s) => s.workspace);
  const setModelCenterOpen = useStudioStore((s) => s.setModelCenterOpen);
  const [busy, setBusy] = useState<string | null>(null);
  const [targetLang, setTargetLang] = useState("English");
  const [result, setResult] = useState<{
    key: string;
    language: string;
    cues: TimedTranslatedCue[];
    missing: string[];
    timingVerified: boolean;
  } | null>(null);
  const [approval, setApproval] = useState<{
    preview: AuxiliaryActionPreview;
    key: string;
    language: string;
    cueIds?: string[];
  } | null>(null);
  const [problem, setProblem] = useState("");

  const sourceKey =
    workspace?.project.id === projectId ? previewTimelineSnapshotKey(workspace, episodeId) : "";
  const reply = captureWorkspaceReply();
  const currentKey = useRef(sourceKey);
  currentKey.current = sourceKey;
  const currentLanguage = useRef(targetLang);
  currentLanguage.current = targetLang;

  const cues =
    result?.key === sourceKey && result.language === targetLang ? result.cues : null;
  const missingCueIds = [
    ...new Set([
      ...(cues && result ? result.missing : []),
      ...(cues ?? []).filter((cue) => !cue.translated.trim()).map((cue) => cue.cueId),
    ]),
  ];
  const missingCues = (cues ?? []).filter((cue) => missingCueIds.includes(cue.cueId));
  const srtReady = Boolean(
    cues && result?.timingVerified && !missingCueIds.length && isTranslatedSrtReady(cues),
  );

  async function handleExportJianying() {
    setBusy("jy");
    try {
      if (!await flushPendingSaves()) return showToast("请先保存当前修改，再导出剪映草稿。");
      if (useStudioStore.getState().workspace?.project.id !== projectId) return;
      const res = await getDesktopClient().exportJianyingDraft({ projectId, episodeId });
      showToast(res.message);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "剪映草稿导出失败");
    } finally {
      setBusy(null);
    }
  }

  async function prepareTranslate(cueIds?: string[]) {
    const key = sourceKey;
    const language = targetLang;
    if (!key) return;
    setApproval(null);
    setBusy("prepare-tr");
    setProblem("");
    try {
      if (!await flushPendingSaves() || !reply.active()) return showToast("请先保存修改后再准备翻译。");
      const latest = useStudioStore.getState().workspace;
      if (!latest || previewTimelineSnapshotKey(latest, episodeId) !== key)
        return showToast("成片时间轴已变，请重新查看字幕。");
      const res = await getDesktopClient().prepareAuxiliaryAction({
        kind: "translation",
        projectId,
        episodeId,
        targetLang: language,
        ...(cueIds ? { cueIds } : {}),
      });
      if (!reply.active() || currentKey.current !== key || currentLanguage.current !== language) return;
      if (res.ok) {
        setApproval({ preview: res.preview, key, language, cueIds });
      } else {
        setProblem(res.message);
        showToast(res.message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setProblem(message);
      showToast(message);
    } finally {
      setBusy(null);
    }
  }

  async function handleTranslate(confirmed: NonNullable<typeof approval>) {
    setBusy("tr");
    setProblem("");
    try {
      if (!await flushPendingSaves() || !reply.active()) return showToast("请先保存修改并重新确认。");
      const latest = useStudioStore.getState().workspace;
      if (!latest || previewTimelineSnapshotKey(latest, episodeId) !== confirmed.key ||
          currentLanguage.current !== confirmed.language) return showToast("字幕或语言已变，请重新确认。");
      const res = await getDesktopClient().translateEpisodeSubtitlesV33({
        projectId,
        episodeId,
        targetLang: confirmed.language,
        ...(confirmed.cueIds ? { cueIds: confirmed.cueIds } : {}),
        approvalId: confirmed.preview.approvalId,
      });
      if (!reply.active() || currentKey.current !== confirmed.key || currentLanguage.current !== confirmed.language) {
        return;
      }
      const message =
        !res.ok && /UNKNOWN|待核实/.test(res.message)
          ? "相同翻译请求存在费用待核实（UNKNOWN）的账本记录，已阻止重复发送。"
          : res.message;
      if (!res.ok) setProblem(message);
      if (res.ok && res.cues) {
        if (confirmed.cueIds) {
          const returned = new Set(res.cues.map(cue => cue.cueId));
          const matches = confirmed.cueIds.length === res.cues.length && returned.size === res.cues.length &&
            confirmed.cueIds.every(id => returned.has(id) && missingCueIds.includes(id)) &&
            res.timingSnapshotKey === confirmed.key && res.cues.every(cue => {
              const prev = cues?.find(row => row.cueId === cue.cueId);
              return prev && prev.orderIndex === cue.orderIndex && prev.shotId === cue.shotId &&
                prev.original === cue.original && prev.speaker === cue.speaker &&
                prev.startSec === cue.startSec && prev.endSec === cue.endSec;
            });
          if (!matches) {
            setProblem("补译结果与原字幕、时码或批准范围不符，已保留原译文。请核对本次费用。");
            return;
          }
        }
        setResult((old) => {
          const replaced = new Set(confirmed.cueIds ?? []);
          const preserved =
            confirmed.cueIds && old?.key === confirmed.key && old.language === confirmed.language
              ? old.cues.filter((cue) => !replaced.has(cue.cueId))
              : [];
          const priorMissing =
            confirmed.cueIds && old?.key === confirmed.key && old.language === confirmed.language
              ? old.missing.filter((id) => !replaced.has(id))
              : [];
          return {
            key: confirmed.key,
            language: confirmed.language,
            cues: [...preserved, ...res.cues!].sort((a, b) => a.orderIndex - b.orderIndex),
            missing: [...new Set([...priorMissing, ...(res.missingCueIds ?? [])])],
            timingVerified:
              res.timingSnapshotKey === confirmed.key &&
              (!confirmed.cueIds || Boolean(old?.timingVerified)),
          };
        });
      }
      showToast(message);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setProblem(message);
      showToast(message);
    } finally {
      setBusy(null);
    }
  }

  function handleDownloadSrt() {
    if (!cues || !srtReady) return;
    const srtContent = buildTranslatedSrt(cues);
    const url = URL.createObjectURL(new Blob([srtContent], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `aivora_${episodeId.slice(-6)}_${targetLang}.srt`;
    link.click();
    URL.revokeObjectURL(url);
    showToast(`已下载 ${cues.length} 条译制字幕，请复核成片。`);
  }

  async function handleCopyBilingual() {
    if (!cues || cues.length === 0) return;
    const text = cues
      .map(
        (c, i) =>
          `${i + 1}. [${c.speaker || "旁白"}] ${c.original}\n   -> ${c.translated || "[缺失，待补译]"}`,
      )
      .join("\n");
    await navigator.clipboard.writeText(text);
    showToast(`已复制 ${cues.length} 条双语对照台词`);
  }

  return (
    <div className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3 flex flex-col gap-2 text-[11px]">
      <div className="flex flex-wrap items-center gap-3 text-[var(--text-secondary)]">
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={aigcLabeling}
            onChange={(e) => onToggleAigc(e.target.checked)}
          />
          <Shield className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
          <span>2026 AIGC 双重标识（角标+元数据）</span>
        </label>
        {aigcLabeling && onChangeAigcLabelText && (
          <input
            type="text"
            aria-label="AIGC 标识文字"
            data-testid="aigc-label-text-input"
            maxLength={120}
            value={aigcLabelText}
            onChange={(e) => onChangeAigcLabelText(e.target.value)}
            placeholder="AI生成"
            className="aivora-input !py-0.5 !px-2 !text-[11px] w-28"
          />
        )}
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={autoRoomTone}
            onChange={(e) => onToggleRoomTone(e.target.checked)}
          />
          <Volume2 className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
          <span>自动环境底噪连续铺底（防切镜死寂）</span>
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-[var(--border-subtle)]">
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void handleExportJianying()}
          className="btn-secondary !py-1 !px-2.5"
        >
          <FileOutput className="w-3.5 h-3.5" /> {busy === "jy" ? "导出中…" : "导出剪映草稿包"}
        </button>
        <select
          value={targetLang}
          onChange={(e) => {
            setTargetLang(e.target.value);
            setApproval(null);
          }}
          className="aivora-input !py-1 !px-2 !text-[11px]"
        >
          <option value="English">英语 (EN)</option>
          <option value="Japanese">日语 (JA)</option>
          <option value="Korean">韩语 (KO)</option>
          <option value="Spanish">西班牙语 (ES)</option>
        </select>
        <button
          type="button"
          disabled={busy !== null || !sourceKey}
          onClick={() => void prepareTranslate()}
          className="btn-secondary !py-1 !px-2.5"
        >
          <Languages className="w-3.5 h-3.5" /> {busy === "tr" ? "译制中…" : "出海译制字幕"}
        </button>
        {cues && missingCueIds.length > 0 && (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void prepareTranslate(missingCueIds)}
            className="btn-secondary !py-1 !px-2 border-[var(--accent-amber)] text-[var(--accent-amber-text)]"
          >
            补译缺失 {missingCueIds.length} 条
          </button>
        )}
        {cues && cues.length > 0 && (
          <>
            <button
              type="button"
              disabled={!srtReady}
              onClick={handleDownloadSrt}
              className="btn-secondary !py-1 !px-2"
            >
              <Download className="w-3 h-3" /> 下载 .srt ({cues.length})
            </button>
            <button
              type="button"
              onClick={() => void handleCopyBilingual()}
              className="btn-secondary !py-1 !px-2"
            >
              <Copy className="w-3 h-3" /> 复制双语稿
            </button>
          </>
        )}
      </div>

      {approval && (
        <AuxiliaryApprovalCard
          preview={approval.preview}
          disabled={busy !== null || approval.key !== sourceKey || approval.language !== targetLang}
          onCancel={() => setApproval(null)}
          onConfirm={() => {
            const selected = approval;
            setApproval(null);
            void handleTranslate(selected);
          }}
        />
      )}

      {problem && (
        <div
          role="alert"
          className="rounded-lg bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] p-2 text-[11px] text-[var(--accent-danger-ink)] flex flex-col gap-1"
        >
          <span>{problem}</span>
          {/UNKNOWN|待核实/.test(problem) && (
            <div className="flex flex-wrap items-center gap-2">
              <span>
                本次翻译的费用仍未知，请先向服务商核对并在项目预算中完成人工核账；当前不提供自动清账或自动重发。
              </span>
              <button
                type="button"
                onClick={() => setModelCenterOpen(true)}
                className="btn-secondary !py-0.5 !px-2 text-[10px]"
              >
                查看项目预算
              </button>
            </div>
          )}
        </div>
      )}

      {cues && (
        <div
          role="status"
          className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2 text-[11px] text-[var(--text-secondary)] flex flex-col gap-1"
        >
          <div>
            {missingCueIds.length
              ? `缺失 ${missingCueIds.length} 条，待补译。`
              : cues.length
                ? `已返回 ${cues.length} 条译文。`
                : "未返回译文，请重新检查。"}{" "}
            <span>译文返回不代表费用已结清。重复发送前请核账。</span>
            {srtReady
              ? "已绑定当前最终时间快照，请复核成片。"
              : "字幕不完整或最终时间不可核验，SRT 导出暂不可用。"}
          </div>
          {missingCues.length > 0 && (
            <div
              data-testid="missing-translation-cues"
              className="flex flex-col gap-1 pt-1 border-t border-[var(--border-subtle)]"
            >
              {missingCues.map((cue) => (
                <div key={cue.cueId} className="flex items-center justify-between gap-2 text-[10px]">
                  <span className="truncate text-[var(--accent-amber-text)]">
                    #{cue.orderIndex + 1} [{cue.speaker || "旁白"}] {cue.original}
                  </span>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void prepareTranslate([cue.cueId])}
                    className="text-[var(--accent-primary-text)] hover:underline shrink-0 cursor-pointer"
                  >
                    单独补译
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
