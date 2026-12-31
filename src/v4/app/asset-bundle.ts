import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { CrossProjectAssetProvenance, ProjectAsset, ProjectRepository } from "../core";
import type { AssetCandidate, FilmEntity, FilmVariant } from "../film";
import { importMedia, type MediaTools } from "../media";
import type { TimelineDocument } from "../timeline";

type Repo = ProjectRepository<TimelineDocument>;

export interface SharedAssetBundleManifest {
  readonly schema: "aivora-shared-asset-bundle-v1";
  readonly originProjectId: string;
  readonly originProjectTitle: string;
  readonly originRevision: number;
  readonly rightsNote: string;
  readonly exportedAt: string;
  readonly entity: { kind: FilmEntity["kind"]; name: string };
  readonly variants: { exportKey: string; name: string; description?: string }[];
  readonly references: {
    fileName: string;
    originalName: string;
    sha256: string;
    byteLength: number;
    role: string;
    variantExportKey?: string;
    adopted: boolean;
  }[];
}

/**
 * Exports an entity's mother + variant reference images and provenance manifest for explicit
 * cross-project sharing without mutating or coupling the source project.
 */
export async function exportEntityAssetBundle(
  repo: Repo,
  entityId: string,
  outputDir: string,
  rightsNote = "同创作者跨工程显式复用（保留原工程版本与权利记录）",
): Promise<SharedAssetBundleManifest> {
  const snapshot = repo.snapshot();
  const outline = snapshot.film.outline;
  if (!outline || outline.scriptRevision !== snapshot.film.scriptRevision) {
    throw new Error("请先确认当前剧本提纲再导出共享资产包。");
  }
  const entity = outline.entities.find((item) => item.id === entityId);
  if (!entity) throw new Error("待导出的角色/场景/道具不存在。");

  const variants = snapshot.film.variants.filter(
    (v) => v.entityId === entityId && v.outlineId === outline.id && v.scriptRevision === snapshot.film.scriptRevision,
  );
  const candidates = snapshot.film.candidates.filter(
    (c) => c.entityId === entityId && c.outlineId === outline.id && c.scriptRevision === snapshot.film.scriptRevision,
  );
  if (!candidates.length) throw new Error("该资产尚无已绑定参考图，无法导出共享资产包。");

  await mkdir(outputDir, { recursive: true });
  if (!(await lstat(outputDir)).isDirectory()) throw Error("共享目录不可为链接。");
  await mkdir(join(outputDir, "files"));
  const variantKeys = new Map(variants.map((v, idx) => [v.id, `variant-${idx + 1}`]));
  const adoptedIds = new Set(snapshot.film.adoptions.map((a) => a.candidateId));
  const references: SharedAssetBundleManifest["references"] = [];

  for (const [index, candidate] of candidates.entries()) {
    const asset = snapshot.assets.find((a) => a.id === candidate.assetId && a.kind === "image");
    if (!asset) continue;
    const sourcePath = repo.resolveAssetPath(asset.id);
    const bytes = await readFile(sourcePath);
    const actualSha = createHash("sha256").update(bytes).digest("hex");
    if (actualSha !== asset.sha256) throw new Error("源参考图片字节摘要不匹配，已中止导出。");
    const ext = extname(asset.relativePath) || ".png";
    const fileName = `ref-${index + 1}-${asset.sha256.slice(0, 12)}${ext}`;
    await writeFile(join(outputDir, "files", fileName), bytes, {flag:"wx"});
    references.push({
      fileName,
      originalName: asset.name,
      sha256: asset.sha256,
      byteLength: asset.byteLength,
      role: candidate.role,
      ...(candidate.variantId ? { variantExportKey: variantKeys.get(candidate.variantId) } : {}),
      adopted: adoptedIds.has(candidate.id),
    });
  }

  const manifest: SharedAssetBundleManifest = {
    schema: "aivora-shared-asset-bundle-v1",
    originProjectId: snapshot.project.id,
    originProjectTitle: snapshot.project.title,
    originRevision: snapshot.revision,
    rightsNote: rightsNote.trim() || "跨工程显式复用",
    exportedAt: new Date().toISOString(),
    entity: { kind: entity.kind, name: entity.name },
    variants: variants.map((v) => ({
      exportKey: variantKeys.get(v.id)!,
      name: v.name,
      ...(v.description ? { description: v.description } : {}),
    })),
    references,
  };
  await writeFile(join(outputDir, "manifest.json"), JSON.stringify(manifest, null, 2), { encoding: "utf8", flag: "wx" });
  return manifest;
}

/**
 * Imports a shared asset bundle into a target project's confirmed outline.
 * Same-filename different-content assets never overwrite existing project assets (CAS sha256 + fresh IDs).
 */
export async function importEntityAssetBundle(
  repo: Repo,
  bundleDir: string,
  tools: MediaTools,
): Promise<{ entityId: string; importedReferences: number }> {
  if (!(await lstat(bundleDir)).isDirectory() || !(await lstat(join(bundleDir,"files"))).isDirectory()
      || !(await lstat(join(bundleDir,"manifest.json"))).isFile()) throw Error("共享包路径无效或为链接。");
  const manifest = JSON.parse(await readFile(join(bundleDir, "manifest.json"), "utf8")) as SharedAssetBundleManifest;
  if (manifest.schema !== "aivora-shared-asset-bundle-v1") {
    throw new Error("不支持的共享资产包格式。");
  }
  let snap = repo.snapshot();
  const outline = snap.film.outline;
  if (!outline || outline.scriptRevision !== snap.film.scriptRevision) {
    throw new Error("请先在目标工程确认当前故事节拍，再导入跨工程共享资产包。");
  }

  if (!manifest.references.length || new Set(manifest.references.map(r=>r.fileName.toLowerCase())).size !== manifest.references.length)
    throw Error("共享包缺少引用或存在同名文件。");
  const matches = outline.entities.filter(e=>e.kind===manifest.entity.kind && e.name===manifest.entity.name);
  if (matches.length>1) throw Error("同名实体不唯一，请先区分目标。");
  const prepared = new Map<SharedAssetBundleManifest["references"][number],Awaited<ReturnType<typeof importMedia>>>();
  for (const ref of manifest.references) {
    if (ref.variantExportKey && !manifest.variants.some(v=>v.exportKey===ref.variantExportKey)) throw Error("共享包版本引用缺失。");
    const filePath = join(bundleDir, "files", ref.fileName);
    if (!/^ref-[1-9][0-9]*-[0-9a-f]{12}[.][a-z0-9]+$/i.test(ref.fileName)) throw Error("共享包文件名无效。");
    const stat = await lstat(filePath);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== ref.byteLength) throw Error("共享文件类型或长度无效。");
    const bytes = await readFile(filePath);
    if (createHash("sha256").update(bytes).digest("hex") !== ref.sha256) {
      throw new Error(`共享资产文件 ${ref.fileName} 摘要校验失败。`);
    }
    const imported = await importMedia(filePath, repo.projectDir, tools);
    if (imported.kind !== "image" || imported.sha256 !== ref.sha256) {
      throw new Error("导入共享参考图摘要不符。");
    }

    prepared.set(ref,imported);
  }
  return repo.commitAssetBundle(snap.revision, () => {
  let targetEntity = outline.entities.find((e) => e.kind === manifest.entity.kind && e.name === manifest.entity.name);
  if (!targetEntity) {
    targetEntity = { id: randomUUID(), kind: manifest.entity.kind, name: manifest.entity.name };
    snap = repo.execute({
      expectedRevision: snap.revision,
      operationId: randomUUID(),
      command: {
        type: "setFilmOutline",
        outline: { ...outline, id: randomUUID(), entities: [...outline.entities, targetEntity] },
      },
    });
  }
  const activeOutline = snap.film.outline!;
  const variantIdByKey = new Map<string, string>();
  for (const v of manifest.variants) {
    const existing = snap.film.variants.find(
      (item) => item.entityId === targetEntity!.id && item.name === v.name &&
        item.outlineId === activeOutline.id && item.scriptRevision === snap.film.scriptRevision,
    );
    if (existing) {
      variantIdByKey.set(v.exportKey, existing.id);
    } else {
      const variant: FilmVariant = {
        id: randomUUID(),
        entityId: targetEntity.id,
        name: v.name,
        ...(v.description ? { description: v.description } : {}),
        scriptRevision: snap.film.scriptRevision,
        outlineId: activeOutline.id,
      };
      snap = repo.execute({
        expectedRevision: snap.revision,
        operationId: randomUUID(),
        command: { type: "addFilmVariant", variant },
      });
      variantIdByKey.set(v.exportKey, variant.id);
    }
  }

  const provenance: CrossProjectAssetProvenance = {
    kind: "shared-asset",
    originProjectId: manifest.originProjectId,
    originProjectTitle: manifest.originProjectTitle,
    originRevision: manifest.originRevision,
    rightsNote: manifest.rightsNote,
    exportedAt: manifest.exportedAt,
  };

  let count = 0;
  for (const ref of manifest.references) {
    const imported = prepared.get(ref)!;
    const existingSameHash = snap.assets.find((a) => a.sha256 === imported.sha256 && a.kind === "image");
    const asset: ProjectAsset = existingSameHash ?? {
      id: randomUUID(),
      kind: "image",
      name: ref.originalName,
      relativePath: imported.relativePath,
      sha256: imported.sha256,
      byteLength: imported.byteLength,
      sharedProvenance: provenance,
    };
    const variantId = ref.variantExportKey ? variantIdByKey.get(ref.variantExportKey) : undefined;
    const candidate: AssetCandidate = {
      id: randomUUID(),
      entityId: targetEntity.id,
      assetId: asset.id,
      scriptRevision: snap.film.scriptRevision,
      outlineId: activeOutline.id,
      role: ref.role,
      ...(variantId ? { variantId } : {}),
    };
    if (!existingSameHash) {
      snap = repo.execute({
        expectedRevision: snap.revision,
        operationId: randomUUID(),
        command: { type: "addImportedAssetCandidate", asset, candidate },
      });
    } else {
      snap = repo.execute({
        expectedRevision: snap.revision,
        operationId: randomUUID(),
        command: { type: "addAssetCandidate", candidate },
      });
    }
    if (ref.adopted) {
      snap = repo.execute({
        expectedRevision: snap.revision,
        operationId: randomUUID(),
        command: { type: "adoptAssetCandidate", candidateId: candidate.id },
      });
    }
    count += 1;
  }

  return { entityId: targetEntity.id, importedReferences: count };
  });
}

