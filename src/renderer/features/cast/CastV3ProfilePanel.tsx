import { useState } from "react";
import { Layers, Mic2, Plus, Trash2 } from "lucide-react";
import type { Asset } from "@shared/types/domain";
import type { AssetVariant, AssetVoiceProfile } from "@shared/types/v3-production";

export function CastV3ProfilePanel({
  asset,
  onSave,
}: {
  asset: Asset;
  onSave: (patch: { variants?: AssetVariant[]; voiceProfile?: AssetVoiceProfile | null }) => void;
}) {
  const [newVariantLabel, setNewVariantLabel] = useState("");
  const [newVariantDesc, setNewVariantDesc] = useState("");
  const [voiceId, setVoiceId] = useState(asset.voiceProfile?.voiceId ?? asset.voiceId ?? "");
  const [refAudioPath, setRefAudioPath] = useState(asset.voiceProfile?.refAudioPath ?? "");
  const [speed, setSpeed] = useState(asset.voiceProfile?.speed ?? 1.0);
  const [dictText, setDictText] = useState(
    Object.entries(asset.voiceProfile?.pronunciationDict ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
  );

  const variants = asset.variants ?? [];

  function handleAddVariant() {
    const label = newVariantLabel.trim();
    if (!label) return;
    const next: AssetVariant[] = [
      ...variants,
      {
        id: `var_${Date.now().toString(36)}`,
        label,
        description: newVariantDesc.trim(),
        mediaPath: null,
        mediaSha256: null,
        baseLookDerived: true, // 强制 Base-Look 衍生，严禁盲文换装导致变脸
      },
    ];
    onSave({ variants: next });
    setNewVariantLabel("");
    setNewVariantDesc("");
  }

  function handleSaveVoiceProfile() {
    const pronunciationDict: Record<string, string> = {};
    for (const line of dictText.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0) {
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k && v) pronunciationDict[k] = v;
      }
    }
    onSave({
      voiceProfile: {
        voiceId: voiceId.trim() || null,
        refAudioPath: refAudioPath.trim() || null,
        speed: Number(Math.max(0.5, Math.min(2, speed)).toFixed(2)),
        styleNotes: asset.voiceProfile?.styleNotes ?? "",
        pronunciationDict,
      },
    });
  }

  return (
    <div className="flex flex-col gap-3 pt-2 border-t border-[var(--border-subtle)] text-[11px]">
      {asset.kind === "character" && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
            <Layers className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
            <span>换装/战损变体（Base-Look 衍生防变脸）</span>
          </div>
          {variants.map((v) => (
            <div key={v.id} className="flex items-center justify-between gap-2 rounded-md bg-[var(--bg-inset)] px-2 py-1">
              <div className="min-w-0">
                <div className="font-medium text-[var(--text-primary)] truncate">{v.label}</div>
                {v.description && <div className="text-[10px] text-[var(--text-muted)] truncate">{v.description}</div>}
              </div>
              <button
                type="button"
                onClick={() => onSave({ variants: variants.filter((x) => x.id !== v.id) })}
                className="p-1 text-[var(--text-muted)] hover:text-red-400 cursor-pointer"
                title="移除变体"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          ))}
          <div className="flex gap-1.5">
            <input
              value={newVariantLabel}
              onChange={(e) => setNewVariantLabel(e.target.value)}
              placeholder="如：雨夜湿衣 / 右肩战损"
              className="aivora-input flex-1 !py-1 !text-[11px]"
            />
            <button type="button" onClick={handleAddVariant} className="btn-secondary !px-2 !py-1">
              <Plus className="w-3 h-3" /> 添加
            </button>
          </div>
          <input
            value={newVariantDesc}
            onChange={(e) => setNewVariantDesc(e.target.value)}
            placeholder="仅描述服装/妆造/伤痕差异（保留基准五官）"
            className="aivora-input !py-1 !text-[11px]"
          />
        </div>
      )}

      {asset.kind === "character" && (
        <div className="flex flex-col gap-1.5 pt-2 border-t border-[var(--border-subtle)]">
          <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
            <Mic2 className="w-3.5 h-3.5 text-[var(--accent-primary-text)]" />
            <span>定制音色档案 / 零样本克隆与多音字词典</span>
          </div>
          <input
            value={voiceId}
            onChange={(e) => setVoiceId(e.target.value)}
            placeholder="Custom voice_id（如 Fish / ElevenLabs 音色ID）"
            className="aivora-input !py-1 !text-[11px]"
          />
          <div className="flex items-center gap-2">
            <input
              value={refAudioPath}
              onChange={(e) => setRefAudioPath(e.target.value)}
              placeholder="克隆参考音频（assets/...wav）"
              className="aivora-input flex-1 !py-1 !text-[11px]"
            />
            <label className="inline-flex items-center gap-1 text-[10px] shrink-0 text-[var(--text-secondary)]">
              语速
              <input
                type="number"
                step={0.05}
                min={0.5}
                max={2}
                value={speed}
                onChange={(e) => setSpeed(Number(e.target.value))}
                className="aivora-input w-14 !py-0.5 !px-1 !text-[11px] tabular-nums"
              />
            </label>
          </div>
          <textarea
            rows={2}
            value={dictText}
            onChange={(e) => setDictText(e.target.value)}
            placeholder={"多音字/专名读音（每行一条）：\n陆照=陆 zhào"}
            className="aivora-input !py-1 !text-[11px] font-mono"
          />
          <button type="button" onClick={handleSaveVoiceProfile} className="btn-secondary !py-1 self-end">
            保存音色档案
          </button>
        </div>
      )}
    </div>
  );
}
