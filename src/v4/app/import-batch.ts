import { basename } from "node:path";
import type { ProjectAsset, ProjectRepository } from "../core";
import { importMedia, type MediaTools } from "../media";

/**
 * Validate and copy each selected file before the one project registration command.
 * Copied CAS bytes may remain unregistered on a failed batch: never delete an existing
 * hash, because another project operation/handle may already own it.
 */
export async function importProjectBatch<T>(
  repo: ProjectRepository<T>, paths: readonly string[], mediaKind: "reference" | "audio" | undefined,
  expectedRevision: number, operationId: string, tools: MediaTools,
) {
  if (!paths.length) throw new Error("未选择素材。");
  const required = mediaKind === "reference" ? "image" : mediaKind === "audio" ? "audio" : "video";
  const assets: ProjectAsset[] = [];
  let file = "";
  try {
    for (const path of paths) {
      file = basename(path);
      const imported = await importMedia(path, repo.projectDir, tools);
      if (imported.kind !== required) throw new Error("请导入所选类型的本地素材。");
      const { id, kind, name, relativePath, sha256, byteLength, durationTick } = imported;
      assets.push({ id, kind, name, relativePath, sha256, byteLength, durationTick });
    }
    file = "";
    // No project revision, receipt or undo entry until the entire selection passes.
    return repo.execute({ expectedRevision, operationId, command: { type: "addAssets", assets } });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new Error(`整批素材未登记，原始文件与已登记素材未修改。${file ? `文件「${file}」：` : ""}${cause}`);
  }
}
