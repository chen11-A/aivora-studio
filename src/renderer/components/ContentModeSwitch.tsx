import { captureWorkspaceReply } from "../store/studio-session";
import { useState } from "react";
import { Lightbulb, ScrollText } from "lucide-react";
import type { Episode, EpisodeContentMode } from "../../shared/types/domain";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";

export type ProgressiveContentMode = "idea" | "script";

export type ContentModeMeta = {
  id: ProgressiveContentMode;
  label: string;
  shortLabel: string;
  hint: string;
};

const CONTENT_MODE_META: Record<ProgressiveContentMode, ContentModeMeta> = {
  idea: {
    id: "idea",
    label: "灵感起步",
    shortLabel: "灵感",
    hint: "先沉淀创意梗概与角色情绪，再渐进式扩写为标准剧本",
  },
  script: {
    id: "script",
    label: "剧本起步",
    shortLabel: "剧本",
    hint: "直接编辑场次对白与动作描写，支持即刻智能拆镜",
  },
};

export function normalizeContentMode(
  mode?: EpisodeContentMode | null,
): ProgressiveContentMode {
  return mode === "idea" ? "idea" : "script";
}

export function getContentModeMeta(mode: ProgressiveContentMode): ContentModeMeta {
  return CONTENT_MODE_META[mode];
}

export function EpisodeContentModeBadge(props: {
  projectId: string;
  episode: Episode;
  onUpdated?: (updated: Episode) => void;
}) {
  const { projectId, episode, onUpdated } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const applyIncomingWorkspace = useStudioStore((s) => s.applyIncomingWorkspace);

  const [saving, setSaving] = useState(false);
  const current = normalizeContentMode(episode.contentMode);
  const isLegacy = episode.contentMode === "legacy";

  async function handleSwitch(nextMode: ProgressiveContentMode) {
    if (saving || (nextMode === current && !isLegacy)) return;
    const reply = captureWorkspaceReply();
    setSaving(true);
    try {
      const updated = await getDesktopClient().updateEpisode({
        projectId,
        episodeId: episode.id,
        contentMode: nextMode,
      });
      if (!reply.active()) return;
      const ws = useStudioStore.getState().workspace;
      if (ws && ws.project.id === projectId) {
        applyIncomingWorkspace({
          ...ws,
          episodes: ws.episodes.map((ep) => (ep.id === updated.id ? updated : ep)),
        });
      }
      onUpdated?.(updated);
      showToast(`已切换为「${CONTENT_MODE_META[nextMode].label}」模式`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      data-testid="episode-content-mode-badge"
      data-mode={current}
      title={CONTENT_MODE_META[current].hint}
      className="inline-flex items-center rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-0.5 text-[10px] shrink-0"
    >
      <button
        type="button"
        data-testid="content-mode-btn-idea"
        disabled={saving}
        onClick={() => void handleSwitch("idea")}
        className={`aivora-pressable px-1.5 py-0.5 rounded-md inline-flex items-center gap-1 cursor-pointer transition-colors ${
          current === "idea"
            ? "bg-[var(--accent-amber-soft)] text-[var(--accent-amber-text)] font-semibold border border-[var(--accent-amber-border)]"
            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        }`}
      >
        <Lightbulb className="w-3 h-3 shrink-0" />
        <span>灵感起步</span>
      </button>
      <button
        type="button"
        data-testid="content-mode-btn-script"
        disabled={saving}
        onClick={() => void handleSwitch("script")}
        className={`aivora-pressable px-1.5 py-0.5 rounded-md inline-flex items-center gap-1 cursor-pointer transition-colors ${
          current === "script"
            ? "bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] font-semibold border border-[var(--accent-primary-border)]"
            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        }`}
      >
        <ScrollText className="w-3 h-3 shrink-0" />
        <span>剧本起步</span>
      </button>
    </div>
  );
}

export function NewProjectContentModeSelector(props: {
  value: ProgressiveContentMode;
  onChange: (mode: ProgressiveContentMode) => void;
}) {
  const { value, onChange } = props;
  return (
    <div
      data-testid="new-project-content-mode-selector"
      className="grid grid-cols-2 gap-2"
    >
      {(["idea", "script"] as const).map((mode) => {
        const meta = CONTENT_MODE_META[mode];
        const active = value === mode;
        const Icon = mode === "idea" ? Lightbulb : ScrollText;
        return (
          <button
            key={mode}
            type="button"
            data-testid={`new-project-mode-${mode}`}
            onClick={() => onChange(mode)}
            className={`aivora-pressable rounded-xl border p-2.5 text-left flex flex-col gap-1 cursor-pointer transition-colors ${
              active
                ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--text-primary)]"
                : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <div className="flex items-center gap-1.5 text-[12px] font-semibold">
              <Icon className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
              <span>{meta.label}</span>
            </div>
            <div className="text-[10px] text-[var(--text-muted)] leading-snug">{meta.hint}</div>
          </button>
        );
      })}
    </div>
  );
}
