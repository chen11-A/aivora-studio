import {
  DIRECTOR_SHOT_FIELD_LABELS,
  DIRECTOR_SHOT_SCALAR_FIELDS,
  directorShotDifferences,
  formatDirectorShotFieldValue,
  sameDirectorFieldValue,
} from "../../shared/director-shot-diff";
import type {
  DirectorFieldConflictItem,
  DirectorMergeInspection,
} from "../../shared/director-v33-types";
import {
  matchProposedScenesToExisting,
  matchProposedShotsToExisting,
  type FlatProposedShot,
} from "../../shared/shot-matcher";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";
import { computeEpisodeDependencySha256 } from "./proposal-snapshot";

const ALLOWED_MERGE_SHOT_KEYS = new Set<string>([
  ...DIRECTOR_SHOT_SCALAR_FIELDS,
  "characterAssetIds",
  "speakerAssetId",
  "speakerStatus",
  "updatedAt",
]);

function sameNonMergeableShotFields(a: Shot, b: Shot): boolean {
  const strip = (shot: Shot) =>
    Object.fromEntries(
      Object.entries(shot)
        .filter(([key]) => !ALLOWED_MERGE_SHOT_KEYS.has(key))
        .sort(([x], [y]) => x.localeCompare(y)),
    );
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

function hasAnyMergeableShotChange(oldShot: Shot, nowShot: Shot): boolean {
  if (
    DIRECTOR_SHOT_SCALAR_FIELDS.some((field) => !Object.is(oldShot[field], nowShot[field]))
  ) {
    return true;
  }
  return JSON.stringify(oldShot.characterAssetIds) !== JSON.stringify(nowShot.characterAssetIds);
}

type StructuralCheckResult =
  | { error: string }
  | {
      oldShots: Shot[];
      currentShots: Shot[];
      matched: Map<number, Shot>;
    };

function validateMergeStructure(
  proposal: DirectorProposal,
  baseline: ProjectWorkspace,
  current: ProjectWorkspace,
  episodeId: string,
): StructuralCheckResult {
  const oldShots = baseline.shots.filter((s) => s.episodeId === episodeId);
  const currentShots = current.shots.filter((s) => s.episodeId === episodeId);
  if (
    oldShots.length !== currentShots.length ||
    oldShots.some((s) => !currentShots.some((now) => now.id === s.id))
  ) {
    return { error: "镜头已增删，旧提案无法安全合并，请重新拆镜。" };
  }
  const hybrid = {
    ...current,
    shots: [...current.shots.filter((s) => s.episodeId !== episodeId), ...oldShots],
  };
  if (computeEpisodeDependencySha256(hybrid, episodeId) !== proposal.targetDependencySha256) {
    return { error: "场次、素材或角色设定已变化，请重新拆镜。" };
  }
  if (
    oldShots.some(
      (old) => {
        const now = currentShots.find((s) => s.id === old.id)!;
        // A same-name recast is invisible to a plain text three-way merge.
        return !sameNonMergeableShotFields(old, now) || (old.speaker === now.speaker &&
          (old.speakerAssetId !== now.speakerAssetId || old.speakerStatus !== now.speakerStatus));
      },
    )
  ) {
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
        hasAnyMergeableShotChange(old, currentShots.find((s) => s.id === old.id)!),
    )
  ) {
    return { error: "提案将移除已被作者修改的镜头，请重新拆镜。" };
  }
  return { oldShots, currentShots, matched };
}

export function inspectDirectorProposalMerge(
  proposal: DirectorProposal,
  baseline: ProjectWorkspace | null,
  current: ProjectWorkspace,
  episodeId: string,
): DirectorMergeInspection {
  const currentDepSha = computeEpisodeDependencySha256(current, episodeId);
  if (!proposal.targetDependencySha256 || currentDepSha === proposal.targetDependencySha256) {
    return {
      dependencyChanged: false,
      hasTrustedBaseline: true,
      mergeError: null,
      conflicts: [],
      preservedAuthorEdits: [],
    };
  }
  if (!baseline) {
    return {
      dependencyChanged: true,
      hasTrustedBaseline: false,
      mergeError:
        "当前分集的场次、镜头、素材或角色设定已发生变化，旧提案缺少可信基线，已拦截写入；请重新生成提案。",
      conflicts: [],
      preservedAuthorEdits: [],
    };
  }

  const check = validateMergeStructure(proposal, baseline, current, episodeId);
  if ("error" in check) {
    return {
      dependencyChanged: true,
      hasTrustedBaseline: true,
      mergeError: check.error,
      conflicts: [],
      preservedAuthorEdits: [],
    };
  }

  const conflicts: DirectorFieldConflictItem[] = [];
  const preservedAuthorEdits: DirectorFieldConflictItem[] = [];
  let index = 0;
  for (const scene of proposal.scenes) {
    for (const shot of scene.shots) {
      const old = check.matched.get(index++);
      if (!old) continue;
      const now = check.currentShots.find((s) => s.id === old.id)!;
      const diffs = directorShotDifferences(old, now, shot, {
        baselineAssets: baseline.assets,
        currentAssets: current.assets,
      });
      for (const diff of diffs) {
        const item: DirectorFieldConflictItem = {
          key: `${old.id}:${diff.field}`,
          shotId: old.id,
          shotTitle: now.title,
          field: diff.field,
          fieldLabel: DIRECTOR_SHOT_FIELD_LABELS[diff.field],
          baseline: diff.baseline,
          current: diff.current,
          proposed: diff.proposed,
          baselineDisplay: formatDirectorShotFieldValue(diff.field, diff.baseline),
          currentDisplay: formatDirectorShotFieldValue(diff.field, diff.current),
          proposedDisplay: formatDirectorShotFieldValue(diff.field, diff.proposed),
          conflict: diff.conflict,
        };
        if (diff.conflict) {
          conflicts.push(item);
        } else if (
          !sameDirectorFieldValue(diff.field, diff.current, diff.baseline) &&
          sameDirectorFieldValue(diff.field, diff.proposed, diff.baseline)
        ) {
          preservedAuthorEdits.push(item);
        }
      }
    }
  }

  return {
    dependencyChanged: true,
    hasTrustedBaseline: true,
    mergeError: null,
    conflicts,
    preservedAuthorEdits,
  };
}

export function mergeDirectorProposalFields(
  proposal: DirectorProposal,
  baseline: ProjectWorkspace,
  current: ProjectWorkspace,
  episodeId: string,
  choices: Record<string, "keep" | "proposal">,
): {
  proposal?: DirectorProposal;
  appliedChoices?: Record<string, "keep" | "proposal">;
  preservedCharacterAssetIds?: Record<string, string[]>;
  error?: string;
} {
  const check = validateMergeStructure(proposal, baseline, current, episodeId);
  if ("error" in check) {
    return { error: check.error };
  }

  const next = structuredClone(proposal);
  const appliedChoices: Record<string, "keep" | "proposal"> = {};
  const preservedCharacterAssetIds: Record<string, string[]> = {};
  let index = 0;
  for (const scene of next.scenes) {
    for (const shot of scene.shots) {
      const old = check.matched.get(index++);
      if (!old) continue;
      const now = check.currentShots.find((s) => s.id === old.id)!;
      shot.existingShotId = old.id;
      const diffs = directorShotDifferences(old, now, shot, {
        baselineAssets: baseline.assets,
        currentAssets: current.assets,
      });
      for (const diff of diffs) {
        const key = `${old.id}:${diff.field}`;
        const choice = choices[key];
        if (diff.conflict && choice !== "keep" && choice !== "proposal") {
          return {
            error: `镜头「${now.title}」的${DIRECTOR_SHOT_FIELD_LABELS[diff.field]}（${diff.field}）已被双方修改，请逐项选择保留作者版本或采用新提案。`,
          };
        }
        if (diff.conflict && choice) appliedChoices[key] = choice;
        if (
          diff.field === "durationSec" &&
          choice === "proposal" &&
          now.trimOutSec > Number(diff.proposed)
        ) {
          return { error: `镜头「${now.title}」的现有出点超出提案时长，请先调整裁点。` };
        }
        const shouldKeepAuthor =
          choice === "keep" ||
          (!diff.conflict &&
            !sameDirectorFieldValue(diff.field, diff.current, diff.baseline) &&
            sameDirectorFieldValue(diff.field, diff.proposed, diff.baseline));
        if (shouldKeepAuthor) {
          if (diff.field === "characters") {
            shot.characters = Array.isArray(diff.current)
              ? diff.current.map((item) => String(item))
              : [];
            preservedCharacterAssetIds[old.id] = [...now.characterAssetIds];
          } else {
            (shot as unknown as Record<string, unknown>)[diff.field] = diff.current;
            if (diff.field === "speaker") {
              shot.speakerAssetId = now.speakerAssetId;
              shot.speakerStatus = now.speakerStatus;
            }
          }
        }
      }
    }
  }
  return { proposal: next, appliedChoices, preservedCharacterAssetIds };
}
