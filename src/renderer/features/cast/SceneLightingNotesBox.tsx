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
      <label htmlFor="cast-scene-lighting" className="text-[11px] font-medium text-[var(--text-secondary)] flex items-center gap-1.5">
        <Sun className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
        <span>场景主光</span>
      </label>
      <p className="text-[10px] text-[var(--text-muted)] leading-snug">
        用门窗等固定物件描述光从哪来，不用「画面左边」。锁定参考图后，绑定此场景的首帧和 Flow 提示词会带上空间描述；复制到 Flow 不会上传图片。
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
        id="cast-scene-lighting"
        data-testid="scene-lighting-notes-input"
        rows={3}
        value={asset.lightingNotes ?? ""}
        onChange={(e) => onChangeLighting(e.target.value)}
        placeholder="例如：主光从北墙木窗照入，略冷；反拍时仍从同一扇窗进光。"
        className="input-field p-2 text-[11px] leading-relaxed resize-none"
      />
    </div>
  );
}
