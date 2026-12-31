import { createHash } from "node:crypto";
import { createReadStream, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { AssetVerificationIssue, ProjectAsset, ProjectContent } from "./types";
import { validateAsset } from "./model";
import { fileDigest, verifyVfrProvenance } from "./provenance";
import type { TimelineDocument } from "../timeline";

/** Resolve only the registered managed file; no path or symlink escapes. */
export function resolveManagedMedia(projectDir: string, asset: ProjectAsset): string {
  validateAsset(asset);
  const root = realpathSync(projectDir);
  const media = join(root, "media");
  if (!lstatSync(media).isDirectory()) throw new Error("工程素材目录无效或指向链接。");
  const path = join(root, ...asset.relativePath.split("/"));
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size !== asset.byteLength) throw new Error("素材文件缺失或大小发生变化。");
  const actual = realpathSync(path);
  const rel = relative(root, actual);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("素材路径超出工程目录。");
  }
  return actual;
}

/** Expensive verification is explicit; editing a timeline does not rehash all source media. */
export async function verifyManagedMedia(
  projectDir: string,
  assets: readonly ProjectAsset[],
): Promise<AssetVerificationIssue[]> {
  const issues: AssetVerificationIssue[] = [];
  for (const asset of assets) {
    try {
      const path = resolveManagedMedia(projectDir, asset);
      if (asset.provenance) { verifyVfrProvenance(projectDir, asset); continue; }
      const hash = createHash("sha256");
      let actualBytes = 0;
      for await (const chunk of createReadStream(path)) {
        hash.update(chunk);
        actualBytes += chunk.length;
      }
      if (actualBytes !== asset.byteLength || hash.digest("hex") !== asset.sha256) {
        throw new Error("素材内容与已登记摘要不一致。");
      }
    } catch (error) {
      issues.push({
        assetId: asset.id,
        message: error instanceof Error ? error.message : "无法验证素材。",
      });
    }
  }
  return issues;
}

/** Recheck every part of the shot, including retained audio and any rebound V2, on commit and redo. */
export function verifyFixedSources<Timeline>(projectDir:string,content:ProjectContent<Timeline>,takeId:string):void {
  const take=content.production.takes.find(t=>t.id===takeId)!;
  const prior=content.production.takes.find(t=>t.id===content.production.takeSelections.find(s=>s.shotId===take.shotId)?.takeId)!;
  const sources=new Set([take.assetId,prior.assetId]);
  const timeline=content.timeline as unknown as TimelineDocument;
  for(const clip of timeline.tracks.find(t=>t.kind==="video")?.clips??[]){
    if((clip.shotId??clip.id)!==take.shotId)continue;
    sources.add(clip.assetId);
    if(clip.lockedSource)sources.add(clip.lockedSource.assetId);
  }
  const layer=content.production.episodeOverlays?.find(o=>o.episodeId===content.production.activeEpisodeId);
  for(const clip of layer?.document.clips??[])sources.add(clip.assetId);
  for(const id of sources){
    const asset=content.assets.find(a=>a.id===id)!,actual=fileDigest(resolveManagedMedia(projectDir,asset));
    if(actual.sha256!==asset.sha256||actual.byteLength!==asset.byteLength)throw Error("固定窗口原候选或新候选素材摘要已改变。");
    verifyVfrProvenance(projectDir,asset);
  }
}
