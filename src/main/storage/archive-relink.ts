import { createHash } from "node:crypto";
import { realpathSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { ArchiveProblem } from "../../shared/types/archive-relink";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { activeGenerationCountForProject } from "../jobs/in-flight-generation";
import { copyStreamingExclusive, ensureSafeChildDir, inspectFileFull, isSafeFileSegment, stillAtPath } from "./asset-cleanup-fs";
import { inspectArchiveMedia } from "./archive-media-validation";
import type { ProjectStore } from "./project-store";
import { readWorkspaceFromDb } from "./project-reader";
import { sanitizeArchiveEntryName } from "./zip-archive";

function impactIndex(ws: ProjectWorkspace, wanted: Set<string>) {
  const hit = new Map<string, Set<string>>();
  const mark = (file: string | null | undefined, id: string) => {
    const rel = file?.replaceAll("\\", "/");
    if (!rel || !wanted.has(rel)) return;
    if (!hit.has(rel)) hit.set(rel, new Set());
    hit.get(rel)!.add(id);
  };
  const byAsset = new Map<string, Set<string>>();
  for (const asset of ws.assets) {
    const paths = new Set([asset.mediaPath, ...asset.candidatePaths, asset.voiceProfile?.refAudioPath,
      ...(asset.variants ?? []).map(v => v.mediaPath)].filter((p): p is string => !!p && wanted.has(p.replaceAll("\\", "/"))));
    if (paths.size) byAsset.set(asset.id, paths);
  }
  const sceneById = new Map(ws.scenes.map(s => [s.id, s]));
  const episodes = new Map(ws.episodes.map(e => [e.id, e]));
  const shots = new Map(ws.shots.map(s => [s.id, s]));
  for (const t of ws.takes) mark(t.mediaPath, t.shotId);
  for (const s of ws.shots) {
    const scene = sceneById.get(s.sceneId);
    const cues = episodes.get(s.episodeId)?.bgmCues ?? [];
    for (const id of [ws.project.bgmAssetId, scene?.locationAssetId, ...(scene?.sceneReferenceAssetIds ?? []),
      ...s.characterAssetIds, ...(s.propAssetIds ?? []), ...(s.requiredRefAssetIds ?? []), s.speakerAssetId,
      ...(s.dialogueTurns ?? []).map(t => t.speakerAssetId), ...Object.keys(s.assetVariantMap ?? {}),
      ...cues.filter(c => c.startShotIndex <= s.orderIndex && s.orderIndex <= c.endShotIndex).map(c => c.assetId)]) {
      if (id) for (const file of byAsset.get(id) ?? []) mark(file, s.id);
    }
    mark(s.endFrameMediaPath, s.id);
    mark(s.referenceVideoPath, s.id);
    mark(s.preservedNativeAudio?.mediaPath, s.id);
  }
  return (file: string) => {
    const grouped = new Map<string, string[]>();
    for (const id of hit.get(file) ?? []) {
      const s = shots.get(id);
      if (!s) continue;
      if (!grouped.has(s.episodeId)) grouped.set(s.episodeId, []);
      grouped.get(s.episodeId)!.push((s.orderIndex + 1) + " · " + s.title + " (" + s.id + ")");
    }
    return [...grouped].map(([id, list]) => ({ episode: (episodes.get(id)?.title ?? "") + " (" + id + ")", shots: list.sort() }));
  };
}

function allowed(file: string) {
  try {
    return file.startsWith("assets/") && /\.(png|jpe?g|webp|mp4|mov|webm|mkv|m4v|mp3|wav|aac|m4a|ogg|flac|glb|ply|splat)$/i.test(file) &&
      sanitizeArchiveEntryName(file).every(isSafeFileSegment);
  } catch { return false; }
}

export function currentArchiveIssues(projects: ProjectStore, projectId: string): ArchiveProblem[] {
  return projects.withProjectDb(projectId, (db, dir) => {
    const expected = new Map<string, string>();
    const issues = inspectArchiveMedia(db, dir, { expected });
    if (!issues.length) return [];
    const ws = readWorkspaceFromDb(db, projectId, dir);
    const index = impactIndex(ws, new Set(issues.map(i => i.path)));
    return issues.map(issue => {
      const impacted = index(issue.path);
      const sha = issue.kind === "missing" && allowed(issue.path) ? expected.get(issue.path) : undefined;
      const basis = createHash("sha256").update(JSON.stringify([projectId, dir, issue, sha, impacted])).digest("hex");
      return { ...issue, impacted, expected: sha, basis };
    });
  });
}

export function reconnectFile(projects: ProjectStore, projectId: string, item: ArchiveProblem, source: string) {
  const fresh = currentArchiveIssues(projects, projectId).find(i => i.path === item.path && i.basis === item.basis);
  if (!fresh?.expected) throw new Error("缺件或影响范围已变化，请重新扫描。");
  const proof = inspectFileFull(source, true);
  if (!proof?.size || proof.sha256 !== fresh.expected) throw new Error("文件摘要不符或源文件不可用，未重连。");
  projects.withProjectDb(projectId, (db, dir) => {
    if (activeGenerationCountForProject(projectId) || db.get("SELECT 1 FROM jobs WHERE status='running' LIMIT 1"))
      throw new Error("任务运行中，请稍后再重连。");
    const parts = sanitizeArchiveEntryName(fresh.path);
    const name = parts.pop()!;
    const parent = parts.reduce((p, key) => ensureSafeChildDir(p, key), realpathSync.native(dir));
    const target = join(parent, name);
    const written = copyStreamingExclusive(source, target, proof);
    try {
      const check = inspectFileFull(target, true);
      if (check?.fileIdentity !== written || check.sha256 !== fresh.expected) throw new Error("写入后复核失败。");
    } catch (err) {
      if (stillAtPath(target, written)) unlinkSync(target);
      throw err;
    }
  });
}
