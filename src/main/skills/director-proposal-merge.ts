import { DIRECTOR_SHOT_FIELDS, directorShotDifferences } from "../../shared/director-shot-diff";
import {
  matchProposedScenesToExisting,
  matchProposedShotsToExisting,
  type FlatProposedShot,
} from "../../shared/shot-matcher";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";
import { computeEpisodeDependencySha256 } from "./proposal-snapshot";

export function mergeDirectorProposalFields(
  proposal: DirectorProposal,
  baseline: ProjectWorkspace,
  current: ProjectWorkspace,
  episodeId: string,
  choices: Record<string, "keep" | "proposal">,
): {
  proposal?: DirectorProposal;
  appliedChoices?: Record<string, "keep" | "proposal">;
  error?: string;
} {
  const oldShots = baseline.shots.filter((s) => s.episodeId === episodeId);
  const shots = current.shots.filter((s) => s.episodeId === episodeId);
  if (oldShots.length !== shots.length || oldShots.some((s) => !shots.some((now) => now.id === s.id))) {
    return { error: "镜头已增删，旧提案无法安全合并，请重新拆镜。" };
  }
  const hybrid = {
    ...current,
    shots: [...current.shots.filter((s) => s.episodeId !== episodeId), ...oldShots],
  };
  if (computeEpisodeDependencySha256(hybrid, episodeId) !== proposal.targetDependencySha256) {
    return { error: "场次、素材或角色设定已变化，请重新拆镜。" };
  }
  const allowed = new Set<string>([...DIRECTOR_SHOT_FIELDS, "updatedAt"]);
  const sameOtherFields = (a: Shot, b: Shot) => {
    const strip = (shot: Shot) =>
      Object.fromEntries(
        Object.entries(shot)
          .filter(([key]) => !allowed.has(key))
          .sort(([x], [y]) => x.localeCompare(y)),
      );
    return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
  };
  if (oldShots.some((old) => !sameOtherFields(old, shots.find((s) => s.id === old.id)!))) {
    return { error: "镜头的关联或剪辑字段已变化，请重新拆镜。" };
  }
  const flat: FlatProposedShot[] = [];
  proposal.scenes.forEach((scene, sceneIndex) =>
    scene.shots.forEach((shot) => flat.push({ flatIndex: flat.length, sceneIndex, shot })),
  );
  const sceneMatches = matchProposedScenesToExisting(
    proposal.scenes,
    baseline.scenes.filter((s) => s.episodeId === episodeId),
  );
  const matched = matchProposedShotsToExisting(flat, oldShots, {
    matchedSceneByIndex: sceneMatches,
  });
  const matchedIds = new Set([...matched.values()].map((shot) => shot.id));
  if (
    oldShots.some(
      (old) =>
        !matchedIds.has(old.id) &&
        DIRECTOR_SHOT_FIELDS.some((field) => !Object.is(old[field], shots.find((s) => s.id === old.id)![field])),
    )
  ) {
    return { error: "提案将移除已被作者修改的镜头，请重新拆镜。" };
  }

  const next = structuredClone(proposal);
  const appliedChoices: Record<string, "keep" | "proposal"> = {};
  let index = 0;
  for (const scene of next.scenes) {
    for (const shot of scene.shots) {
      const old = matched.get(index++);
      if (!old) continue;
      const now = shots.find((s) => s.id === old.id)!;
      shot.existingShotId = old.id;
      for (const diff of directorShotDifferences(old, now, shot)) {
        const choice = choices[`${old.id}:${diff.field}`];
        if (diff.conflict && choice !== "keep" && choice !== "proposal") {
          return {
            error: `镜头「${now.title}」的 ${diff.field} 已被双方修改，请逐项选择作者版本或提案版本。`,
          };
        }
        if (diff.conflict && choice) appliedChoices[`${old.id}:${diff.field}`] = choice;
        if (
          diff.field === "durationSec" &&
          choice === "proposal" &&
          now.trimOutSec > Number(diff.proposed)
        ) {
          return { error: `镜头「${now.title}」的现有出点超出提案时长，请先调整裁点。` };
        }
        if (
          choice === "keep" ||
          (!diff.conflict &&
            !Object.is(diff.current, diff.baseline) &&
            Object.is(diff.proposed, diff.baseline))
        ) {
          (shot as unknown as Record<string, unknown>)[diff.field] = diff.current;
        }
      }
    }
  }
  return { proposal: next, appliedChoices };
}
