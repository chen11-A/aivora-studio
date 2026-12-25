import { useState } from "react";
import { ImagePlus, Layers, Lock, Mic2, Plus, Trash2, Unlock } from "lucide-react";
import type { Asset } from "@shared/types/domain";
import type { AssetVariant, AssetVoiceProfile } from "@shared/types/v3-production";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { VariantImpactPanel } from "./VariantImpactPanel";

export function CastV3ProfilePanel({
  asset,
  onSave,
}: {
  asset: Asset;
  onSave: (patch: { variants?: AssetVariant[]; voiceProfile?: AssetVoiceProfile | null }) => void;
}) {
  const applyIncomingWorkspace = useStudioStore((s) => s.applyIncomingWorkspace);
  const showToast = useStudioStore((s) => s.showToast);
  const workspace = useStudioStore((s) => s.workspace);
  const [newVariantLabel, setNewVariantLabel] = useState("");
  const [newVariantDesc, setNewVariantDesc] = useState("");
  const [importingId, setImportingId] = useState<string | null>(null);
  const [voiceId, setVoiceId] = useState(asset.voiceProfile?.voiceId ?? asset.voiceId ?? "");
  const [refAudioPath, setRefAudioPath] = useState(asset.voiceProfile?.refAudioPath ?? "");
  const [speed, setSpeed] = useState(asset.voiceProfile?.speed ?? 1.0);
  const [dictText, setDictText] = useState(
    Object.entries(asset.voiceProfile?.pronunciationDict ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
  );

  const api = getDesktopClient();
  const variants = asset.variants ?? [];
  const rasterCandidates = (asset.candidatePaths ?? []).filter((p) => !p.endsWith(".svg"));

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
        locked: false,
        baseLookDerived: true,
      },
    ];
    onSave({ variants: next });
    setNewVariantLabel("");
    setNewVariantDesc("");
  }

  async function handleImportVariantImg(variantId: string) {
    const old = variants.find((item) => item.id === variantId);
    if (old?.mediaPath) {
      onSave({ variants: [...variants, { ...old, id: `var_${crypto.randomUUID()}`, label: `${old.label.slice(0, 54)}（新版本）`, mediaPath: null, mediaSha256: null, locked: false }] });
      showToast("已保留旧造型并新增空白版本，请为新版本导入图片");
      return;
    }
    setImportingId(variantId);
    try {
      const res = await api.importAssetVariantImage({
        projectId: asset.projectId,
        assetId: asset.id,
        variantId,
      });
      if (res.workspace) applyIncomingWorkspace(res.workspace);
      if (res.message) showToast(res.message);
    } finally {
      setImportingId(null);
    }
  }

  function handleToggleVariantLock(variant: AssetVariant) {
    if (!variant.mediaPath) {
      showToast("请先为该造型导入或选择一张参考定妆图后再锁定");
      return;
    }
    const nextLocked = !(variant.locked !== false);
    onSave({
      variants: variants.map((v) => (v.id === variant.id ? { ...v, locked: nextLocked } : v)),
    });
  }

  function handlePickCandidateForVariant(variantId: string, mediaPath: string) {
    const old = variants.find((item) => item.id === variantId);
    if (old?.mediaPath && old.mediaPath !== mediaPath) {
      onSave({ variants: [...variants, { ...old, id: `var_${crypto.randomUUID()}`, label: `${old.label.slice(0, 54)}（新版本）`, mediaPath: mediaPath || null, mediaSha256: null, locked: Boolean(mediaPath) }] });
      showToast("已保留旧造型并新增版本；请在目标镜头中明确选择");
      return;
    }
    onSave({
      variants: variants.map((v) =>
        v.id === variantId
          ? { ...v, mediaPath: mediaPath || null, locked: Boolean(mediaPath) }
          : v,
      ),
    });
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
            <span>角色衣橱 / 状态变体（换装不换脸 · 独立锁定图）</span>
          </div>
          {variants.map((v) => {
            const isLocked = Boolean(v.mediaPath && v.locked !== false);
            return (
              <div
                key={v.id}
                className="flex flex-col gap-1.5 rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    {v.mediaPath ? (
                      <img
                        src={api.mediaUrl(asset.projectId, v.mediaPath)}
                        alt={v.label}
                        className="w-9 h-9 rounded object-cover border border-[var(--border-subtle)] shrink-0"
                      />
                    ) : (
                      <div className="w-9 h-9 rounded bg-[var(--bg-hover)] border border-dashed border-[var(--border-subtle)] flex items-center justify-center text-[9px] text-[var(--text-muted)] shrink-0">
                        无图
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--text-primary)] truncate flex items-center gap-1">
                        <span>{v.label}</span>
                        {isLocked && (
                          <span className="px-1 py-0.2 rounded bg-[var(--accent-success-soft)] text-[var(--accent-success-text)] text-[9px]">
                            已锁图
                          </span>
                        )}
                      </div>
                      {v.description && (
                        <div className="text-[10px] text-[var(--text-muted)] truncate">{v.description}</div>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={importingId === v.id}
                      onClick={() => void handleImportVariantImg(v.id)}
                      className="btn-secondary !px-1.5 !py-1 !text-[10px]"
                      title="导入该衣橱造型的定妆参考图并锁定"
                    >
                      <ImagePlus className="w-3 h-3" />
                      <span>{v.mediaPath ? "换图" : "导图"}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleVariantLock(v)}
                      className={`btn-secondary !px-1.5 !py-1 !text-[10px] ${
                        isLocked ? "text-[var(--accent-success-text)]" : "text-[var(--text-muted)]"
                      }`}
                      title={isLocked ? "已锁定造型参考图（点击解锁回退基准脸）" : "锁定该造型参考图"}
                    >
                      {isLocked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (workspace?.shots.some((shot) => shot.assetVariantMap?.[asset.id] === v.id)) { showToast("此造型仍被镜头引用，请先解除引用"); return; }
                        onSave({ variants: variants.filter((x) => x.id !== v.id) });
                      }}
                      className="p-1 text-[var(--text-muted)] hover:text-red-400 cursor-pointer"
                      title="移除变体"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
                {workspace && workspace.project.id === asset.projectId && <VariantImpactPanel workspace={workspace} asset={asset} variantId={v.id} />}
                {rasterCandidates.length > 0 && (
                  <select
                    value={v.mediaPath ?? ""}
                    onChange={(e) => handlePickCandidateForVariant(v.id, e.target.value)}
                    className="aivora-input !py-0.5 !text-[10px]"
                    aria-label={`${v.label}选用候选定妆图`}
                  >
                    <option value="">不单独指定图片（沿用基准定妆图 + 造型文字）</option>
                    {rasterCandidates.map((candPath, idx) => (
                      <option key={candPath} value={candPath}>
                        选用候选定妆图 #{idx + 1}（{candPath.split("/").pop()}）
                      </option>
                    ))}
                  </select>
                )}
              </div>
            );
          })}
          <div className="flex gap-1.5">
            <input
              value={newVariantLabel}
              onChange={(e) => setNewVariantLabel(e.target.value)}
              placeholder="如：雨夜蓑衣 / 战损状态"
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
