import type { ProjectWorkspace } from "../../shared/types/domain";
import { hashConfinedFile } from "../jobs/locked-media-integrity";

// Local provenance only. Match the bytes of a known bake, including a
// renamed copy or a file still on disk after the shot was unbound. A random
// filename or a grey colour distribution cannot classify an unknown PNG.
export function assertRealContactMedia(ws: ProjectWorkspace, digest: string, kind: "image"|"video") {
  const sha = digest.toLowerCase();
  const reject = () => { throw Error("素材与已知的 3D 预演一致。请改用真实底片和同机位写实目标图。"); };
  const prefix = sha.slice(0, 16);
  const paths = new Set<string>(kind === "video" ? ["assets/spatial3d_" + prefix + ".mp4"] :
    ["assets/spatial3d_first_" + prefix + ".png", "assets/spatial3d_last_" + prefix + ".png"]);
  for (const t of ws.takes) {
    if (t.kind === kind && t.mediaSha256?.toLowerCase() === sha && t.providerInfo.includes("[3D预演垫图]"))
      reject();
  }
  for (const s of ws.shots) {
    const b = s.spatialBlocking;
    if (!b) continue;
    if (kind === "image" && b.compositionTrialSha256?.toLowerCase() === sha) reject();
    const media = kind === "video" ? [b.bakedRefVideoPath] : [b.bakedFirstFramePath, b.bakedLastFramePath];
    for (const path of media) {
      if (!path) continue;
      // Current bakes are content-addressed. Avoid re-reading every large
      // video in the episode to compare one clip. Also check legacy names.
      const key = /^assets\/spatial3d_(?:first_|last_)?([a-f0-9]{16})\./i.exec(path)?.[1];
      if (!key || key.toLowerCase() === prefix) paths.add(path);
    }
  }
  for (const path of paths) if (hashConfinedFile(ws.dirPath, path) === sha) reject();
}
