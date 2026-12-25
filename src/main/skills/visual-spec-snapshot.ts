import { existsSync } from "node:fs";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { VisualSpecContent, VisualSpecSnapshot } from "../../shared/types/visual-spec";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { sha256FileSyncChunked } from "../storage/cas-file";

/** Resolve non-empty fields from project to scene to shot; exceptions accumulate, references are unioned. */
export function captureVisualSpecSnapshot(ws: ProjectWorkspace, shot?: Shot | null): VisualSpecSnapshot {
  const applicable = (ws.visualSpecs ?? []).filter((item) => item.projectId === ws.project.id && (
    (item.scope === "project" && item.scopeId === ws.project.id) ||
    (item.scope === "scene" && shot && item.scopeId === shot.sceneId) ||
    (item.scope === "shot" && shot && item.scopeId === shot.id)
  ));
  const order = { project: 0, scene: 1, shot: 2 };
  applicable.sort((a, b) => order[a.scope] - order[b.scope]);
  const effective: VisualSpecContent = { palette: "", materials: "", lighting: "", composition: "", exceptions: "", referenceAssetIds: [] };
  for (const layer of applicable) {
    for (const key of ["palette", "materials", "lighting", "composition"] as const) if (layer.content[key].trim()) effective[key] = layer.content[key];
    if (layer.content.exceptions.trim()) effective.exceptions += `${effective.exceptions ? "\n" : ""}${layer.scope}: ${layer.content.exceptions}`;
    for (const id of layer.content.referenceAssetIds) if (!effective.referenceAssetIds.includes(id)) effective.referenceAssetIds.push(id);
  }
  const references = effective.referenceAssetIds.map((assetId) => {
    const asset = ws.assets.find((item) => item.id === assetId);
    const mediaPath = asset?.mediaPath ?? null;
    const file = mediaPath ? resolveConfinedMediaPath(ws.dirPath, mediaPath) : null;
    let fileSha256: string | null = null;
    try { if (file && existsSync(file)) fileSha256 = sha256FileSyncChunked(file); } catch { /* Missing or unreadable references block submission. */ }
    return { assetId, name: asset?.name ?? "", mediaPath, mediaSha256: asset?.mediaSha256 ?? null,
      updatedAt: asset?.updatedAt ?? "", fileSha256 };
  });
  return { layers: applicable.map(({ scope, scopeId, revision, contentSha256 }) => ({ scope, scopeId, revision, contentSha256 })), effective, references };
}

export function visualSpecPrompt(snapshot: VisualSpecSnapshot): string {
  if (!snapshot.layers.length) return "";
  const fields: [string, string][] = [["色彩", snapshot.effective.palette], ["材质与线条", snapshot.effective.materials], ["光线与色温", snapshot.effective.lighting], ["构图与机位", snapshot.effective.composition], ["例外与原因", snapshot.effective.exceptions]];
  const labels = { project: "作品", scene: "场次", shot: "镜头" };
  const versions = snapshot.layers.map((layer) => `${labels[layer.scope]}第${layer.revision}版`).join("、");
  const refs = snapshot.references.map((ref) => `${ref.name || ref.assetId} (${ref.assetId})`).join("、");
  return `\n[视觉规范]\n版本：${versions}${refs ? `\n参考：${refs}` : ""}\n${fields.filter(([, value]) => value.trim()).map(([label, value]) => `${label}：${value}`).join("\n")}`;
}

/** The review uses the currently confirmed spec; never imply it generated an older take. */
export function visualSpecReviewNotice(current: VisualSpecSnapshot, generated: VisualSpecSnapshot | null | undefined): string {
  if (!generated) return current.layers.length ? "素材生成时的视觉规范版本未知；本次按当前规范审阅，请人工复核差异。" : "";
  return JSON.stringify(current) === JSON.stringify(generated) ? "" : "素材生成时的视觉规范与本次审阅规范不同；本次按当前规范审阅，请人工复核差异。";
}
