import { useEffect, useState } from "react";
import { Cpu, FolderOpen, Layers, Loader2, Zap } from "lucide-react";
import type {
  ExportFinishingPackResponse,
  HardwareEncoderPreference,
  HardwareEncoderProbeResult,
} from "@shared/types/v24-cinematics";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { useExportV3Store } from "../../store/useExportV3Store";
import { ExportV3ExtrasPanel } from "./ExportV3ExtrasPanel";

export function ExportAdvancedOptions(props: {
  projectId: string;
  episodeId: string;
  disabled: boolean;
  encoderPreference: HardwareEncoderPreference;
  onEncoderPreferenceChange: (pref: HardwareEncoderPreference) => void;
}) {
  const { projectId, episodeId, disabled, encoderPreference, onEncoderPreferenceChange } = props;
  const revealPath = useStudioStore((s) => s.revealPath);
  const showToast = useStudioStore((s) => s.showToast);

  const [probe, setProbe] = useState<HardwareEncoderProbeResult | null>(null);
  const [probeFailed, setProbeFailed] = useState(false);
  const [packExporting, setPackExporting] = useState(false);
  const [packResult, setPackResult] = useState<ExportFinishingPackResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getDesktopClient()
      .probeHardwareEncoder()
      .then((res) => {
        if (!cancelled) setProbe(res);
      })
      .catch(() => { if (!cancelled) setProbeFailed(true); });
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleExportFinishingPack() {
    if (packExporting || !episodeId) return;
    setPackExporting(true);
    setPackResult(null);
    try {
      const res = await getDesktopClient().exportFinishingPack({
        projectId,
        episodeId,
        fps: "30/1",
      });
      setPackResult(res);
      showToast(res.message);
    } catch (err) {
      const msg = `导出精剪素材包失败：${err instanceof Error ? err.message : String(err)}`;
      setPackResult({ ok: false, message: msg });
      showToast(msg);
    } finally {
      setPackExporting(false);
    }
  }

  const hasGpu = Boolean(probe && probe.selectedAutoEncoder !== "libx264");

  return (
    <div
      data-testid="export-advanced-options"
      className="rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-3 flex flex-col gap-2.5 text-[11px]"
    >
      {/* Hardware Encoder Selection */}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--text-primary)] flex items-center gap-1.5">
            {hasGpu ? (
              <Zap className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            ) : (
              <Cpu className="w-3.5 h-3.5 text-sky-400 shrink-0" />
            )}
            <span>视频编码加速</span>
          </span>
          <span
            data-testid="hw-encoder-probe-badge"
            className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-secondary)]"
          >
            {probe ? probe.label : probeFailed ? "无法确认编码器，请检查 FFmpeg 与 FFprobe 后重新打开" : "正在探测编码器…"}
          </span>
        </div>
        {probe?.unavailableReasons && Object.keys(probe.unavailableReasons).length > 0 && (
          <details className="text-[10px] text-[var(--text-muted)]">
            <summary className="cursor-pointer">硬件编码测试详情；不可用时自动使用 CPU</summary>
            {Object.entries(probe.unavailableReasons).map(([encoder, reason]) => (
              <div key={encoder} className="break-all">
                {encoder}：{reason}
              </div>
            ))}
          </details>
        )}
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            disabled={disabled}
            data-testid="encoder-pref-auto"
            onClick={() => onEncoderPreferenceChange("auto")}
            className={`h-7 px-2 rounded-md border text-[10px] cursor-pointer truncate ${
              encoderPreference === "auto"
                ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--text-primary)] font-medium"
                : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
            }`}
          >
            自动硬编（异常自动回退 CPU）
          </button>
          <button
            type="button"
            disabled={disabled}
            data-testid="encoder-pref-cpu"
            onClick={() => onEncoderPreferenceChange("cpu_only")}
            className={`h-7 px-2 rounded-md border text-[10px] cursor-pointer truncate ${
              encoderPreference === "cpu_only"
                ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--text-primary)] font-medium"
                : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
            }`}
          >
            仅 CPU 确定性软编（libx264）
          </button>
        </div>
      </div>

      {/* Finishing Pack v2.4 (4 real WAV stems + FCPXML 1.10 + OTIO + ASS/SRT) */}
      <div className="pt-2 border-t border-[var(--border-subtle)] flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="font-medium text-[var(--text-primary)] flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5 text-violet-400 shrink-0" />
              <span>专业精剪交接包（DaVinci / Premiere / FCP）</span>
            </div>
            <div className="text-[10px] text-[var(--text-muted)]">
              导出 4 条 48kHz 实声 WAV 分轨 + FCPXML 1.10 + OTIO + ASS/SRT + SHA-256 清单
            </div>
          </div>
          <button
            type="button"
            data-testid="btn-export-finishing-pack"
            disabled={disabled || packExporting || !episodeId}
            onClick={() => void handleExportFinishingPack()}
            className="btn-secondary h-7 px-2.5 text-[11px] shrink-0"
          >
            {packExporting ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Layers className="w-3 h-3" />
            )}
            <span>{packExporting ? "打包中…" : "导出精剪包"}</span>
          </button>
        </div>

        {packResult && (
          <div
            data-testid="finishing-pack-result"
            className={`rounded-lg px-2.5 py-2 border text-[10px] flex items-center justify-between gap-2 ${
              packResult.ok
                ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-ink)]"
                : "bg-[var(--accent-danger-soft)] border-[var(--accent-danger-border)] text-[var(--accent-danger-ink)]"
            }`}
          >
            <span className="break-all">{packResult.message}</span>
            {packResult.ok && packResult.packDir && (
              <button
                type="button"
                onClick={() => void revealPath(packResult.packDir!)}
                className="btn-secondary h-6 px-2 text-[10px] shrink-0"
              >
                <FolderOpen className="w-3 h-3" />
                <span>打开</span>
              </button>
            )}
          </div>
        )}
      </div>
      <ExportV3ExtrasPanel
        projectId={projectId}
        episodeId={episodeId}
        aigcLabeling={useExportV3Store((s) => s.aigcLabeling)}
        aigcLabelText={useExportV3Store((s) => s.aigcLabelText)}
        autoRoomTone={useExportV3Store((s) => s.autoRoomTone)}
        onToggleAigc={(v) => useExportV3Store.getState().setAigcLabeling(v)}
        onChangeAigcLabelText={(v) => useExportV3Store.getState().setAigcLabelText(v)}
        onToggleRoomTone={(v) => useExportV3Store.getState().setAutoRoomTone(v)}
      />
    </div>
  );
}
