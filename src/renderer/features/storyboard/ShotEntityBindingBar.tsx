import { AtSign, Box, LockOpen, MapPin, UserCheck } from "lucide-react";
import type { Asset, Scene, Shot } from "@shared/types/domain";
import { useStudioStore } from "../../store/useStudioStore";

export function ShotEntityBindingBar({
  shot,
  scene,
  assets,
  onToggleCharacterOrScene,
  onInsertMention,
}: {
  shot: Shot;
  scene: Scene | undefined;
  assets: Asset[];
  onToggleCharacterOrScene: (asset: Asset) => void;
  onInsertMention: (token: string) => void;
}) {
  const editShot = useStudioStore((s) => s.editShot);
  const characters = assets.filter((a) => a.kind === "character");
  const scenes = assets.filter((a) => a.kind === "scene");
  const props = assets.filter((a) => a.kind === "prop");
  const propIds = shot.propAssetIds ?? [];
  const variantMap = shot.assetVariantMap ?? {};

  function toggleProp(propId: string) {
    const exists = propIds.includes(propId);
    const next = exists ? propIds.filter((id) => id !== propId) : [...propIds, propId];
    void editShot({ shotId: shot.id, propAssetIds: next });
  }

  function setCharacterVariant(charId: string, variantId: string) {
    const next = { ...variantMap };
    if (!variantId) delete next[charId];
    else next[charId] = variantId;
    void editShot({ shotId: shot.id, assetVariantMap: next });
  }

  if (characters.length === 0 && scenes.length === 0 && props.length === 0) return null;

  return (
    <div
      data-testid="shot-entity-binding-bar"
      className="rounded-lg bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2 flex flex-col gap-2 text-[11px]"
    >
      {characters.length > 0 && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-1 font-medium">
              <UserCheck className="w-3 h-3 text-[var(--accent-primary-text)]" />
              角色与衣橱造型
            </span>
            <span className="text-[var(--text-muted)]">点 @ 插入提示词锚点</span>
          </div>
          <div className="flex flex-wrap gap-1">
            {characters.map((c) => {
              const checked = shot.characterAssetIds.includes(c.id);
              const variants = c.variants ?? [];
              const selectedVar = variantMap[c.id] ?? "";
              return (
                <div key={c.id} className="inline-flex items-center gap-0.5">
                  <button
                    type="button"
                    data-testid={`bind-char-${c.name}`}
                    onClick={() => onToggleCharacterOrScene(c)}
                    className={`aivora-pressable px-2 py-0.5 rounded-md border cursor-pointer inline-flex items-center gap-1 ${
                      checked
                        ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-text)] font-medium"
                        : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
                    }`}
                  >
                    <span>{checked ? `✓ ${c.name}` : c.name}</span>
                    {checked && !c.lockedRef && (
                      <span title="角色尚未锁定定妆参考图">
                        <LockOpen className="w-2.5 h-2.5 text-[var(--accent-amber-text)]" />
                      </span>
                    )}
                  </button>
                  {checked && variants.length > 0 && (
                    <select
                      aria-label={`${c.name}造型选择`}
                      value={selectedVar}
                      onChange={(e) => setCharacterVariant(c.id, e.target.value)}
                      className="aivora-input !py-0.5 !px-1 !text-[10px] max-w-[96px]"
                    >
                      <option value="">默认常服</option>
                      {variants.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.label}
                        </option>
                      ))}
                    </select>
                  )}
                  {checked && (
                    <button
                      type="button"
                      title={`将 @${c.name} 插入画面描述`}
                      onClick={() => onInsertMention(`「${c.name}」`)}
                      className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--accent-primary-text)] cursor-pointer"
                    >
                      <AtSign className="w-3 h-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {scenes.length > 0 && (
        <div className="flex flex-col gap-1 pt-1 border-t border-[var(--border-subtle)]">
          <span className="inline-flex items-center gap-1 text-[10px] font-medium text-[var(--text-secondary)]">
            <MapPin className="w-3 h-3 text-[var(--accent-primary-text)]" />
            场景{scene?.locationZoneLabel ? ` · 分区「${scene.locationZoneLabel}」` : ""}
          </span>
          <div className="flex flex-wrap gap-1">
            {scenes.map((sc) => {
              const isSceneLoc = scene?.locationAssetId === sc.id;
              const checked = isSceneLoc || shot.characterAssetIds.includes(sc.id);
              return (
                <button
                  key={sc.id}
                  type="button"
                  onClick={() => onToggleCharacterOrScene(sc)}
                  className={`aivora-pressable px-2 py-0.5 rounded-md border cursor-pointer ${
                    checked
                      ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-text)] font-medium"
                      : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
                  }`}
                >
                  {checked ? `✓ ${sc.name}` : sc.name}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {props.length > 0 && (
        <div className="flex flex-col gap-1 pt-1 border-t border-[var(--border-subtle)]">
          <span className="inline-flex items-center gap-1 text-[10px] font-medium text-[var(--text-secondary)]">
            <Box className="w-3 h-3 text-[var(--accent-primary-text)]" />
            关键道具绑定（prop）
          </span>
          <div className="flex flex-wrap gap-1">
            {props.map((pr) => {
              const checked = propIds.includes(pr.id);
              return (
                <div key={pr.id} className="inline-flex items-center gap-0.5">
                  <button
                    type="button"
                    data-testid={`bind-prop-${pr.name}`}
                    onClick={() => toggleProp(pr.id)}
                    className={`aivora-pressable px-2 py-0.5 rounded-md border cursor-pointer ${
                      checked
                        ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-text)] font-medium"
                        : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {checked ? `✓ ${pr.name}` : pr.name}
                  </button>
                  {checked && (
                    <button
                      type="button"
                      title={`将道具「${pr.name}」插入画面描述`}
                      onClick={() => onInsertMention(`「${pr.name}」`)}
                      className="p-0.5 rounded text-[var(--text-muted)] hover:text-[var(--accent-primary-text)] cursor-pointer"
                    >
                      <AtSign className="w-3 h-3" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
