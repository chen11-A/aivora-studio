import { Cloud, FolderDown, FolderUp, Image as ImageIcon, Mic } from "lucide-react";
import { useEffect, useState } from "react";
import type { DesktopRequest, RevisionEdit, Snapshot } from "../app/contracts";
import {
  referenceAssetLabel,
  referenceRoleLabel,
  referenceRoles,
  referenceVariantLabel,
  type FilmEntity,
  type ReferenceRole,
} from "../film";
import { acceptsRender } from "./render-identity";

const labels = { character: "角色", location: "场景", prop: "道具" };

type Props = {
  snapshot: Snapshot;
  busy: boolean;
  edit(command: RevisionEdit, description: string): void;
  importImages(): void;
  act?(request: DesktopRequest, description: string): Promise<void>;
};

export function FilmAssets({ snapshot, busy, edit, importImages, act }: Props) {
  const outline = snapshot.film.outline;
  const current = outline?.scriptRevision === snapshot.film.scriptRevision;
  return (
    <section className="panel">
      <div className="row between wrap">
        <h2>角色、场景与道具参考</h2>
        <div className="row wrap">
          {act && current && (
            <button
              disabled={busy}
              onClick={() => void act({ kind: "importAssetBundle", projectId: snapshot.project.id, revision: snapshot.revision }, "导入共享资产包")}
            >
              <FolderDown size={14} strokeWidth={1.75} aria-hidden="true" /> 导入共享资产包
            </button>
          )}
          <button className="primary" disabled={busy} onClick={importImages}>
            <ImageIcon size={14} strokeWidth={1.75} aria-hidden="true" /> 导入参考图片
          </button>
        </div>
      </div>
      <p className="hint">
        本地 PNG / JPEG 或云端生成设定图作为候选参考，支持多视角（主要参考/正脸/全身/侧视）、服装状态变体、角色固定音色与跨集资产包复用。
      </p>
      {!current ? (
        <p className="hint">请先在剧本页确认当前稿的故事节拍。</p>
      ) : !outline?.entities.length ? (
        <p className="hint">本稿还没有实体，请在剧本节拍编辑中添加。</p>
      ) : (
        <div className="film-entities">
          {outline.entities.map((entity) => (
            <EntityCard key={entity.id} entity={entity} snapshot={snapshot} busy={busy} edit={edit} act={act} />
          ))}
        </div>
      )}
    </section>
  );
}

function EntityCard({
  snapshot,
  busy,
  edit,
  act,
  entity,
}: Omit<Props, "importImages"> & { entity: FilmEntity }) {
  const [selected, setSelected] = useState("");
  const [role, setRole] = useState<ReferenceRole>("primary");
  const roles = referenceRoles(entity.kind);
  const selectedRole = roles.includes(role) ? role : "primary";
  const [variantId, setVariantId] = useState("");
  const [variantName, setVariantName] = useState("");
  const [visualPrompt, setVisualPrompt] = useState("");
  const existingVoice = (snapshot.project.characterVoices ?? []).find((v) => v.entityId === entity.id);
  const [voiceName, setVoiceName] = useState(existingVoice?.voiceName ?? "Kore");
  const [voiceStyle, setVoiceStyle] = useState(existingVoice?.stylePrompt ?? "");
  const [image, setImage] = useState<{ url: string; assetId: string; revision: number }>();
  const [error, setError] = useState("");

  const outlineId = snapshot.film.outline?.id;
  const variants = (snapshot.film.variants ?? []).filter(
    (item) => item.entityId === entity.id && item.outlineId === outlineId && item.scriptRevision === snapshot.film.scriptRevision,
  );
  const selectedVariant = variants.some((item) => item.id === variantId) ? variantId : undefined;
  const candidates = (snapshot.film.candidates ?? []).filter(
    (item) =>
      item.entityId === entity.id &&
      item.outlineId === outlineId &&
      item.scriptRevision === snapshot.film.scriptRevision &&
      item.variantId === selectedVariant,
  );
  const adoptedAssetId = (() => {
    const adoptionsForVariant = (snapshot.film.adoptions ?? []).filter(
      (item) => item.entityId === entity.id && item.variantId === selectedVariant,
    );
    const chosen = adoptionsForVariant.find((a) => a.role === "primary") ?? adoptionsForVariant[0];
    if (!chosen) return undefined;
    return candidates.find((c) => c.id === chosen.candidateId)?.assetId;
  })();
  const available = snapshot.assets.filter(
    (asset) => asset.kind === "image" && !candidates.some((item) => item.role === selectedRole && item.assetId === asset.id),
  );

  useEffect(() => {
    if (!adoptedAssetId || !act) return;
    if (image?.revision === snapshot.revision && image.assetId === adoptedAssetId) return;
    let active = true;
    void window.aivoraV4
      ?.request({
        kind: "reference",
        projectId: snapshot.project.id,
        revision: snapshot.revision,
        assetId: adoptedAssetId,
      })
      .then((response) => {
        if (active && response?.kind === "reference" && acceptsRender(snapshot, response) && response.assetId === adoptedAssetId) {
          setImage(response);
        }
      })
      .catch(() => {
        /* manual inspect surfaces detailed errors */
      });
    return () => {
      active = false;
    };
  }, [act, adoptedAssetId, image?.assetId, image?.revision, snapshot]);

  const inspect = async (assetId: string) => {
    setImage(undefined);
    setError("");
    try {
      const response = await window.aivoraV4.request({
        kind: "reference",
        projectId: snapshot.project.id,
        revision: snapshot.revision,
        assetId,
      });
      if (response.kind === "reference" && acceptsRender(snapshot, response) && response.assetId === assetId) {
        setImage(response);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <article className="shot-card entity-card">
      <div className="shot-label">
        <strong>{entity.name}</strong>
        <span className="badge">{labels[entity.kind]}</span>
      </div>
      <div className="reference-preview">
        {image?.revision === snapshot.revision ? (
          <img alt={`${entity.name} 参考图片`} src={image.url} />
        ) : (
          <span>参考图片候选</span>
        )}
      </div>
      {error && <p className="hint" role="alert">{error}</p>}

      <details>
        <summary>母资产 / 版本</summary>
        <div className="stack-8">
          <label className="field">
            参考版本
            <select
              aria-label={`${entity.name} 参考版本`}
              value={selectedVariant ?? ""}
              onChange={(e) => {
                setVariantId(e.target.value);
                setSelected("");
                setImage(undefined);
              }}
            >
              <option value="">母资产</option>
              {variants.map((item) => (
                <option key={item.id} value={item.id}>{referenceVariantLabel(snapshot.film, item.id)}</option>
              ))}
            </select>
          </label>
          <div className="row wrap">
            <input
              aria-label={`${entity.name} 新版本名称`}
              placeholder="例如：雨夜服装"
              value={variantName}
              onChange={(e) => setVariantName(e.target.value)}
            />
            <button
              disabled={busy || !variantName.trim()}
              onClick={() => {
                edit({ type: "addFilmVariant", entityId: entity.id, name: variantName }, "新增资产版本");
                setVariantName("");
              }}
            >
              新增资产版本
            </button>
          </div>
          <p className="hint">不同版本及用途独立采用；不覆盖母资产，不自动改变既有镜头。</p>
        </div>
      </details>

      <div className="welcome-grid">
        <label className="field">
          参考用途
          <select
            aria-label={`${entity.name} 参考用途`}
            value={selectedRole}
            disabled={busy}
            onChange={(e) => {
              setRole(e.target.value as ReferenceRole);
              setSelected("");
            }}
          >
            {roles.map((item) => (
              <option key={item} value={item}>{referenceRoleLabel(item)}</option>
            ))}
          </select>
        </label>
        <label className="field">
          加入候选
          <select aria-label={`${entity.name} 参考素材`} value={selected} onChange={(event) => setSelected(event.target.value)}>
            <option value="">选择已导入图片</option>
            {available.map((asset) => (
              <option value={asset.id} key={asset.id}>{referenceAssetLabel(snapshot.assets, asset.id)}</option>
            ))}
          </select>
        </label>
      </div>

      <button
        disabled={busy || !available.some((asset) => asset.id === selected)}
        onClick={() => {
          edit(
            { type: "addAssetCandidate", entityId: entity.id, assetId: selected, variantId: selectedVariant, role: selectedRole },
            "添加参考候选",
          );
          setSelected("");
        }}
      >
        添加参考候选
      </button>

      {candidates.map((candidate) => {
        const asset = snapshot.assets.find((item) => item.id === candidate.assetId);
        const used = snapshot.film.adoptions.some(
          (item) =>
            item.entityId === entity.id &&
            item.role === candidate.role &&
            item.variantId === selectedVariant &&
            item.candidateId === candidate.id,
        );
        return (
          <div className="candidate-row" key={candidate.id}>
            <small>{referenceRoleLabel(candidate.role)} · {referenceAssetLabel(snapshot.assets, candidate.assetId)}</small>
            <div className="row wrap">
              <button onClick={() => void inspect(candidate.assetId)}>查看图片</button>
              <button
                disabled={busy || used || !asset}
                className={used ? "" : "primary"}
                onClick={() => edit({ type: "adoptAssetCandidate", candidateId: candidate.id }, "采用参考")}
              >
                {used ? "已采用参考" : "采用参考"}
              </button>
            </div>
          </div>
        );
      })}

      <details>
        <summary>扩展设定：云端生图{entity.kind === "character" ? " / 角色音色" : ""} / 资产包导出</summary>
        <div className="stack-8">
          {act && (
            <div className="row wrap">
              <input
                aria-label={`${entity.name} 视觉设定描述`}
                placeholder="输入外观或光影描述（云端生成）"
                value={visualPrompt}
                onChange={(e) => setVisualPrompt(e.target.value)}
              />
              <button
                disabled={busy || !visualPrompt.trim()}
                onClick={() => {
                  void act(
                    {
                      kind: "cloudImage",
                      projectId: snapshot.project.id,
                      revision: snapshot.revision,
                      entityId: entity.id,
                      role: selectedRole,
                      variantId: selectedVariant,
                      visualDirection: visualPrompt.trim(),
                    },
                    "云端生成参考设定图",
                  );
                }}
              >
                <Cloud size={14} strokeWidth={1.75} aria-hidden="true" /> AI 生成设定图 · 核价
              </button>
            </div>
          )}

          {entity.kind === "character" && (
            <div className="stack-8">
              <div className="welcome-grid">
                <label className="field">
                  角色固定音色
                  <select aria-label={`${entity.name} 绑定音色`} value={voiceName} onChange={(e) => setVoiceName(e.target.value)}>
                    {["Kore", "Puck", "Charon", "Fenrir", "Aoede", "Zephyr"].map((v) => (
                      <option key={v} value={v}>{v}</option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  演绎语气
                  <input
                    aria-label={`${entity.name} 语气说明`}
                    placeholder="例如：沉稳内敛"
                    value={voiceStyle}
                    onChange={(e) => setVoiceStyle(e.target.value)}
                  />
                </label>
              </div>
              <button
                disabled={busy}
                onClick={() =>
                  edit(
                    {
                      type: "setCharacterVoice",
                      profile: {
                        entityId: entity.id,
                        voiceName,
                        stylePrompt: voiceStyle.trim(),
                        audioOwnership: "external_dry_dialogue",
                      },
                    },
                    "锁定角色音色",
                  )
                }
              >
                <Mic size={14} strokeWidth={1.75} aria-hidden="true" /> {existingVoice ? `已绑定音色 ${existingVoice.voiceName}` : "锁定角色音色"}
              </button>
            </div>
          )}

          {act && candidates.length > 0 && (
            <button
              disabled={busy}
              onClick={() =>
                void act(
                  { kind: "exportAssetBundle", projectId: snapshot.project.id, revision: snapshot.revision, entityId: entity.id },
                  "导出共享资产包",
                )
              }
            >
              <FolderUp size={14} strokeWidth={1.75} aria-hidden="true" /> 导出跨集资产包
            </button>
          )}
        </div>
      </details>
    </article>
  );
}
