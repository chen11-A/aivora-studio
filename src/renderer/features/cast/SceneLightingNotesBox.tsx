import { Sun } from "lucide-react";
import { SCENE_LIGHTING_PRESETS } from "@shared/prompt-compiler";
import type { Asset } from "@shared/types/domain";

export function SceneLightingNotesBox(props: {
  asset: Asset;
  onChangeLighting: (lightingNotes: string) => void;
}) {
  const { asset, onChangeLighting } = props;
  if (asset.kind !== "scene") return null;

  return (
    <div
      data-testid="scene-lighting-notes-box"
      className="flex flex-col gap-1.5 rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2.5"
    >
      <label className="text-[11px] font-medium text-[var(--text-secondary)] flex items-center gap-1.5">
        <Sun className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
        <span>场次光影与光学基调</span>
      </label>
      <p className="text-[10px] text-[var(--text-muted)] leading-snug">
        填写主光方向、色温与对焦原则后，同一场次下所有镜头的生图、生视频与表演单会自动继承，避免跨镜光源换边。
      </p>
      <div className="flex flex-wrap gap-1">
        {SCENE_LIGHTING_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            data-testid={`lighting-preset-${preset.id}`}
            onClick={() => onChangeLighting(preset.value)}
            className="aivora-pressable px-2 py-0.5 rounded-md bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            {preset.label}
          </button>
        ))}
      </div>
      <textarea
        data-testid="scene-lighting-notes-input"
        rows={3}
        value={asset.lightingNotes ?? ""}
        onChange={(e) => onChangeLighting(e.target.value)}
        placeholder="例如：左前上方阴天窗边柔光，中性略冷自然日光，暗部留细节，对焦锁眼睛不抽动…"
        className="input-field p-2 text-[11px] leading-relaxed resize-none"
      />
    </div>
  );
}
