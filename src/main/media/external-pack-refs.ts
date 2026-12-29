import { constants, copyFileSync, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { resolveEffectiveVariantChain } from "../../shared/asset-variant-tree";
import { compileConcreteContinuityDirectives } from "../../shared/continuity-directives";
import { compileSpatialBlockingPromptLine } from "../../shared/spatial-camera-axis";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { LockedReferenceMediaItem } from "../../shared/types/jobs";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { resolveConfinedMediaPath } from "./media-protocol";

const kinds = { character: "角色", scene: "场景", prop: "道具" };
const extensions = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp" };

function safeStem(name: string): string {
  return Array.from(name, ch => ch.charCodeAt(0) < 32 ? "_" : ch)
    .join("").replace(/[<>:"/\\|?*\s]+/g, "_").slice(0, 48).replace(/[._]+$/g, "") || "参考";
}

/** Use exactly the raster files selected by the native plan's injector, including
 * variant precedence, shot zone exclusions and locked-only asset selection. */
export function prepareExternalPackRefAssets(workspace: ProjectWorkspace, projectDir: string, outputDir: string) {
  const assets = new Map(workspace.assets.map(a => [a.id, a]));
  const refsDir = path.join(outputDir, "参考资产");
  const files = new Map<string, string>();
  const used = new Set<string>();
  const filesByShot = new Map<string, Array<{ file: string; sha256: string; role: string }>>();
  const itemsByShot = new Map<string, LockedReferenceMediaItem[]>();

  function copyOnce(item: LockedReferenceMediaItem, label: string) {
    const key = JSON.stringify([item.assetId, item.mediaPath, item.mediaSha256]);
    const cached = files.get(key);
    if (cached) return cached;
    const source = resolveConfinedMediaPath(projectDir, item.mediaPath);
    if (!source || !lstatSync(source).isFile()) throw new Error("参考图已移动，请重新核对。");
    // The output root is unique to this run. Never reuse or remove a pre-existing folder.
    if (!files.size) mkdirSync(refsDir);
    if (lstatSync(refsDir).isSymbolicLink()) throw new Error("参考资产目录不能是链接。");
    const ext = extensions[item.mime];
    const stem = safeStem(label);
    let name = stem + ext;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = stem + "_" + n + ext;
    const target = path.join(refsDir, name);
    copyFileSync(source, target, constants.COPYFILE_EXCL);
    if (sha256FileSyncChunked(target) !== item.mediaSha256) throw new Error("参考图内容已变化，请重新核对。");
    used.add(name.toLowerCase());
    const relative = "参考资产/" + name;
    files.set(key, relative);
    return relative;
  }

  function slots(shot: Shot, items: LockedReferenceMediaItem[], firstFrame: string | null) {
    const hints = firstFrame ? ["@图像1=本镜首帧（" + firstFrame + "）"] : [];
    const slots: Array<{ file: string; sha256: string; role: string }> = [];
    filesByShot.set(shot.id, slots);
    itemsByShot.set(shot.id, items);
    for (const item of items) {
      if (item.role === "first_frame" || item.role === "last_frame") continue;
      const kind = kinds[item.role];
      // A missing or unlocked variant can fall back to the locked base image.
      // Label the file actually copied, not the unavailable wardrobe request.
      const asset = item.assetId ? assets.get(item.assetId) : undefined;
      const variantId = asset && shot.assetVariantMap?.[asset.id];
      const chain = asset && variantId ? resolveEffectiveVariantChain(asset, variantId) : null;
      // Never select a different file here. Attribute only the exact media locked by the injector.
      const parent = chain?.effectiveMediaPath === item.mediaPath && item.mediaPath !== asset?.mediaPath
        ? chain.inheritedMediaFromLabel : null;
      const selected = asset?.mediaPath === item.mediaPath ? asset.name : item.label.replace(/（([^（）]+)）$/, "·$1");
      const label = parent ? selected + "（沿用" + parent + "）" : selected;
      const rel = copyOnce(item, kind + "_" + label.replace("·", "_"));
      slots.push({ file: rel, sha256: item.mediaSha256, role: item.role });
      hints.push("@图像" + (hints.length + 1) + "=" + kind + "「" + label + "」（" + rel + "）");
    }
    return hints;
  }

  function addSpatial(shot: Shot, guide: { refVideoRelNote: string | null; endFrameRelNote: string | null }) {
    const file = guide.refVideoRelNote ?? guide.endFrameRelNote;
    if (!file) return;
    const source = guide.refVideoRelNote ? shot.referenceVideoPath : shot.endFrameMediaPath;
    const abs = source && resolveConfinedMediaPath(projectDir, source);
    if (!abs) throw new Error("空间参考源图或视频已变化，请重新打包。");
    filesByShot.get(shot.id)!.push({ file, role: guide.refVideoRelNote ? "local_motion_video" : "last_frame",
      sha256: sha256FileSyncChunked(abs) });
  }

  return { slots, addSpatial, itemsByShot, filesByShot, get count() { return files.size; } };
}

export function enrichChineseExternalPrompt(
  workspace: ProjectWorkspace,
  shot: Shot,
  prevShot: Shot | null,
  basePrompt: string,
  slotHints: string[],
): string {
  const extras: string[] = [];
  if (slotHints.length) {
    extras.push(`[参考素材槽位] ${slotHints.join("；")}`);
  }
  const spatialLine = shot.spatialBlocking ? compileSpatialBlockingPromptLine(shot.spatialBlocking, shot.visualPrompt, shot.characterAssetIds) : "";
  if (spatialLine && !basePrompt.includes(spatialLine)) {
    extras.push(`[空间机位] ${spatialLine}`);
  }
  const continuityDirectives = compileConcreteContinuityDirectives(workspace, shot, prevShot, "video")
    .filter((line) => line.trim() && !basePrompt.includes(line));
  if (continuityDirectives.length > 0) {
    extras.push(`[连戏与场记] ${continuityDirectives.join("；")}`);
  }
  const isPostDub = shot.audioMode === "tts_dub" || shot.audioMode === "ambient_plus_vo";
  if (isPostDub && shot.dialogue.trim() && !/闭嘴|口型/.test(basePrompt)) {
    extras.push("[声画约束] 本镜后期独立配音，请勿让画面人物额外乱张嘴念白");
  }
  if (shot.visibleTextConstraint?.trim() && !basePrompt.includes(shot.visibleTextConstraint.trim())) {
    extras.push(`[画面文字护栏] ${shot.visibleTextConstraint.trim()}（保持字形稳定不乱码）`);
  }
  return extras.length > 0 ? `${basePrompt}\n${extras.join("\n")}` : basePrompt;
}
