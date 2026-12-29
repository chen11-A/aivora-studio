import type { ProjectWorkspace } from "../../shared/types/domain";
import type {
  VisualSpecImpactReport, VisualSpecScope, VisualSpecVersion, VisualImpactException,
} from "../../shared/types/visual-spec";
import { indexVisualLayers, mergeVisualLayers } from "./visual-spec-inheritance";

export function computeVisualSpecImpact(
  ws: ProjectWorkspace,
  input: { scope: VisualSpecScope; scopeId: string },
  latestSpecs: readonly VisualSpecVersion[],
  previousSpecs?: readonly VisualSpecVersion[],
): VisualSpecImpactReport {
  const projectId = ws.project.id;
  const current = indexVisualLayers(latestSpecs, projectId);
  const previous = previousSpecs && indexVisualLayers(previousSpecs, projectId);
  const changed = current.get(input.scope, input.scopeId);
  const prior = previous?.get(input.scope, input.scopeId);
  const exceptions: VisualImpactException[] = [];
  const affectedScenes: VisualSpecImpactReport["affectedScenes"] = [];
  const affectedShots: VisualSpecImpactReport["affectedShots"] = [];
  const counts = new Map<string, number>();
  for (const take of ws.takes) counts.set(take.shotId, (counts.get(take.shotId) ?? 0) + 1);

  function impact(sceneId: string, shotId?: string): VisualImpactException["reason"] | null {
    const scene = current.get("scene", sceneId);
    const shot = shotId ? current.get("shot", shotId) : undefined;
    if ((input.scope === "project" && scene?.frozen) || (input.scope !== "shot" && shot?.frozen) ||
        (!previous && changed?.frozen)) return "frozen";
    if (!previous) return null;
    const old = mergeVisualLayers(previous.chain(sceneId, shotId).layers);
    const next = mergeVisualLayers(current.chain(sceneId, shotId).layers);
    if (JSON.stringify(old) !== JSON.stringify(next)) return null;
    return JSON.stringify(prior?.content) === JSON.stringify(changed?.content) ? "unchanged" : "covered";
  }

  const scenesWithChange = new Set<string>();
  for (const shot of ws.shots) {
    if ((input.scope === "scene" && shot.sceneId !== input.scopeId) ||
        (input.scope === "shot" && shot.id !== input.scopeId)) continue;
    const { id, episodeId, title, sceneId } = shot;
    const reason = impact(sceneId, id);
    if (reason) {
      exceptions.push({ scope: "shot", scopeId: id, episodeId, title, reason });
      continue;
    }
    const own = current.get("shot", id);
    affectedShots.push({ id, episodeId, title, sceneId, hasOwnSpec: !!own,
      frozen: !!own?.frozen, existingTakeCount: counts.get(id) ?? 0 });
    scenesWithChange.add(sceneId);
  }
  for (const { id, episodeId, title } of ws.scenes) {
    if ((input.scope === "scene" && id !== input.scopeId) ||
        (input.scope === "shot" && !scenesWithChange.has(id))) continue;
    const reason = input.scope === "shot" ? null : impact(id);
    if (reason) {
      exceptions.push({ scope: "scene", scopeId: id, episodeId, title, reason });
      continue;
    }
    const own = current.get("scene", id);
    affectedScenes.push({ id, episodeId, title, hasOwnSpec: !!own, frozen: !!own?.frozen });
  }
  const prefix = previous ? "本次保存实际影响" : "按层级预计最多涉及";
  return {
    projectId, ...input, affectedScenes, affectedShots, exceptions,
    ...(previous && changed && { comparison: { from: prior?.revision ?? 0, to: changed.revision } }),
    note: prefix + " " + affectedScenes.length + " 个场次、" + affectedShots.length +
      " 个镜头的新计划与审片。已有素材全部保留。冻结与下级覆盖的例外单列。",
  };
}
