import type { DirectorProposal, DirectorShot, FilmOutline } from "../film/types";
import { validateDirectorProposal } from "../film/validation";
import { detached } from "../core/json";

/** Preview only. Pair short, neighbouring lines into a shared dialogue shot.
 * Do not discard an existing camera decision or merge across planned location/variant changes. */
export function compactDialogue(outline: FilmOutline, prior: DirectorProposal, id: string): DirectorProposal {
  validateDirectorProposal(outline, prior);
  if (prior.review) throw Error("结构化计划含逐镜参考，需先另拟本地计划。");
  const shots: DirectorShot[] = [];
  let remaining = Math.min(Math.floor(prior.shots.length / 2), Math.ceil(prior.shots.length / 3));
  let paired = false;
  for (const [i, row] of prior.shots.entries()) {
    const a = shots.at(-1);
    if (!paired && a && remaining && a.sceneId === row.sceneId && !row.variantOverrides && !a.variantOverrides &&
        !a.cameraIntent && !row.cameraIntent && row.continuityMode !== "cross-scene" &&
        a.lines.length && row.lines.length && a.lines.length === a.beatIds.length && row.lines.length === row.beatIds.length &&
        a.durationTick + row.durationTick <= 8 * 240000 &&
        !outline.beats.some(b => (b.separateShot || b.recallAfter || b.handoff || b.reveal) && (a.beatIds.includes(b.id) || row.beatIds.includes(b.id)))) {
      a.beatIds.push(...row.beatIds);
      a.lines.push(...detached(row.lines));
      a.title = "对话合镜";
      a.durationTick += row.durationTick;
      a.referenceEntityIds = [...new Set([...a.referenceEntityIds, ...row.referenceEntityIds])];
      paired = true;
      remaining--;
    } else {
      shots.push({ ...detached(row), id: id + ":shot:" + i });
      paired = false;
    }
  }
  if (shots.length === prior.shots.length) throw Error("未找到可合并的相邻短对白，保留原案。");
  const result = { ...prior, id, shots };
  validateDirectorProposal(outline, result);
  return result;
}
