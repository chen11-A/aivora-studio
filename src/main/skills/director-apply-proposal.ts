import { resolveAuthorizedStoryContext } from "./authorized-story-context";
import { persistProposedShotContinuityInDb, syncSceneContinuityStatesFromAppliedEpisode } from "./director-apply-continuity";
import { writeProposalScenes } from "./write-proposal-scenes";
import { randomUUID } from "node:crypto";
import { validateProposalContinuity } from "../../shared/continuity-validator";
import type { DirectorCharacterResolution } from "../../shared/director-v33-types";
import { computeEpisodeScriptDigest } from "../../shared/script-sync";
import { matchProposedScenesToExisting, matchProposedShotsToExisting, type FlatProposedShot } from "../../shared/shot-matcher";
import type { ContinuityValidationError } from "../../shared/types/continuity";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { DirectorProposalSchema, type DirectorProposal } from "../../shared/types/jobs";
import { ExclusiveAssetFileTracker } from "../storage/exclusive-file-staging";
import { saveDirectorUndoSnapshot, type PersistedDirectorUndoSnapshot } from "../storage/project-maintenance";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { ProjectStore } from "../storage/project-store";
import { assertNoShotLinkedRows, ShotLinkedDeletionError } from "../storage/shot-linked-snapshot";
import type { SqliteDriver } from "../storage/sqlite-driver";
import { isValidCanonicalCharacterName, stripActionSpeechSuffix } from "./cast-extractor";

import { resolveDirectorCharacterIdentities } from "./director-character-identity";
import {
  directorDialogueConflicts,
  incompleteEndingMessage,
  inspectProposalDialogueApprovals,
  isWrongSpeakerConflict,
  saveDirectorDialogueApprovals,
} from "./director-dialogue-gate";
import { containsUncompiledDirection } from "./director-normalizations";
import { loadDirectorProposalBaseline } from "./director-proposal-baseline";
import { mergeDirectorProposalFields } from "./director-proposal-merge";
import { recordDirectorUndoPostApplyDigest } from "./director-undo-guard";
import { computeEpisodeDependencySha256, computeScriptSha256, computeSourceEvidenceDigest } from "./proposal-snapshot";

export type ApplyDirectorResult = {
  ok: boolean;
  alreadyApplied?: boolean;
  stale?: boolean;
  continuityErrors?: ContinuityValidationError[];
  workspace?: ProjectWorkspace;
  undoToken?: string;
  archivedTakesCount?: number;
  message: string;
};

/**
 * F01 + F02 + DB2 transactional director proposal apply:
 * 1. Validates normalizations, continuity transitions, scope, trustworthy snapshot hashes,
 *    3-way field merge choices, R16 author character disambiguation, and R15 dialogue adaptation gates
 *    BEFORE performing any disk or database side effects.
 * 2. Matches scenes and shots 1-to-1 by stable ID or unique verifiable anchors (never array index).
 * 3. Archives takes of removed/unmatched shots into `archived_takes` so no media history is lost.
 * 4. Tracks exclusively created placeholder SVGs so any failure rolls back DB + new SVGs cleanly
 *    without touching pre-existing or shared SVG files.
 */
export function applyDirectorProposalToDb(
  projects: ProjectStore,
  input: {
    projectId: string;
    episodeId: string;
    proposal: DirectorProposal;
    allowIncompleteEnding?: boolean;
    allowDialogueAdaptation?: boolean;
    allowNormalizations?: boolean;
    shotFieldChoices?: Record<string, "keep" | "proposal">;
    characterResolutions?: Record<string, DirectorCharacterResolution>;
  },
  hooks?: {
    beforeCommit?: (db: SqliteDriver) => void;
  },
): ApplyDirectorResult {
  const parsed = DirectorProposalSchema.safeParse(input.proposal);
  if (!parsed.success) return { ok: false, message: "拆镜提案格式无效，请核对资产类型和逐句对白后重试。" };
  if (containsUncompiledDirection(input.proposal)) {
    return { ok: false, message: "镜头参数尚未完成预览与修正，请先核对原值和替代值。" };
  }
  let valid: DirectorProposal = parsed.data;
  if (
    !input.allowNormalizations &&
    valid.scenes.some((scene) => scene.shots.some((shot) => shot.normalizationWarnings?.length))
  ) {
    return { ok: false, message: "镜头建议含不支持的参数，请先检查原值和替代值并明确确认。" };
  }
  if (valid.targetProjectId && valid.targetProjectId !== input.projectId) {
    return { ok: false, stale: true, message: "拆镜提案与当前作品不一致，已拦截写入以防跨作品覆盖。" };
  }
  if (valid.targetEpisodeId && valid.targetEpisodeId !== input.episodeId) {
    const label = valid.targetEpisodeTitle || valid.targetEpisodeId;
    return {
      ok: false,
      stale: true,
      message: `拆镜提案属于「${label}」，与当前目标分集不一致，已拦截写入以防分镜串集。`,
    };
  }
  if (!valid.targetScriptSha256?.trim() || !valid.targetDependencySha256?.trim()) {
    return {
      ok: false,
      stale: true,
      message: "该旧拆镜提案缺少可信的已保存剧本与依赖快照，仅可预览，请重新生成拆镜提案后再采纳。",
    };
  }
  const endingError = incompleteEndingMessage(valid, input.allowIncompleteEnding);
  if (endingError) return { ok: false, message: endingError };

  const proposalId =
    valid.proposalId?.trim() || `prop_${randomUUID().replaceAll("-", "").slice(0, 14)}`;
  const undoToken = `undo_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const fileTracker = new ExclusiveAssetFileTracker();
  let approvedFieldChoices: Record<string, "keep" | "proposal"> = {};
  let preservedCharacterAssetIds: Record<string, string[]> = {};

  let outcome: ApplyDirectorResult | null = null;

  projects.withProjectDb(input.projectId, (db, dirPath) => {
    try {
      db.transaction(() => {
        const before = readWorkspaceFromDb(db, input.projectId, dirPath);
        const targetEp = before.episodes.find((e) => e.id === input.episodeId);
        if (!targetEp) {
          outcome = { ok: false, stale: true, message: "目标分集不存在，无法写入拆镜提案。" };
          return;
        }

        // Idempotency guard against double-click or concurrent apply of the same proposalId
        const already = db.get<{ undo_token: string | null }>(
          `SELECT undo_token FROM applied_director_proposals WHERE proposal_id = ?`,
          proposalId,
        );
        if (already) {
          outcome = {
            ok: false,
            alreadyApplied: true,
            undoToken: already.undo_token ?? undefined,
            message: "该拆镜提案已采纳生效，已拦截重复提交以防重复写入。",
          };
          return;
        }

        // Re-read persisted script and effective dependencies INSIDE transaction before ANY side effect
        const currentScriptSha = computeScriptSha256(targetEp.scriptText);
        if (currentScriptSha !== valid.targetScriptSha256 ||
            (valid.sourceEvidenceDigest && valid.sourceEvidenceDigest !== computeSourceEvidenceDigest(targetEp.sourceAnchors ?? []))) {
          outcome = {
            ok: false,
            stale: true,
            message:
              "剧本正文或原文出处在生成提案后已被修改（含末句或空白变化），旧提案已失效并已拦截写入；现有镜头、Take 与草稿均保持不变，请重新生成提案。",
          };
          return;
        }

        // When a main-process baseline exists, even an unchanged project cannot authorize a modified proposal.
        const registered = db.get("SELECT 1 FROM director_proposal_baselines WHERE proposal_id = ?", proposalId);
        const baseline = loadDirectorProposalBaseline(db, valid, input.projectId, input.episodeId);
        if (baseline?.directorFacts) {
          try {
            const { selection, text } = baseline.directorFacts;
            if (resolveAuthorizedStoryContext(projects, input.projectId, selection, true) !== text) throw new Error();
          } catch {
            outcome = { ok: false, stale: true, message: "所选故事事实已变更或撤回，请重新确认后拆镜。" };
            return;
          }
        }
        if (registered && !baseline) {
          outcome = { ok: false, stale: true, message: "提案与原始拆镜记录不一致，请重新核对原句和逐句身份。" };
          return;
        }
        const currentDepSha = computeEpisodeDependencySha256(before, input.episodeId);
        if (currentDepSha !== valid.targetDependencySha256) {
          const merged =
            baseline &&
            mergeDirectorProposalFields(
              valid,
              baseline,
              before,
              input.episodeId,
              input.shotFieldChoices ?? {},
            );
          if (!merged || !merged.proposal) {
            outcome = {
              ok: false,
              stale: true,
              message:
                merged?.error ??
                "当前分集的场次、镜头、素材或角色设定已发生变化，旧提案缺少可信基线，已拦截写入；请重新生成提案。",
            };
            return;
          }
          valid = merged.proposal;
          approvedFieldChoices = merged.appliedChoices ?? {};
          preservedCharacterAssetIds = merged.preservedCharacterAssetIds ?? {};
        }

        // R16: Apply author character disambiguation choices and re-validate identity & provenance
        const confirmedEpisodeSpeakers = new Set(
          before.shots
            .filter((s) => s.episodeId === targetEp.id && s.speakerStatus === "confirmed" && s.speaker.trim())
            .map((s) => s.speaker.trim()),
        );
        const charResolution = resolveDirectorCharacterIdentities(
          valid,
          before.assets,
          targetEp.scriptText,
          confirmedEpisodeSpeakers,
          input.characterResolutions,
        );
        if (!charResolution.ok) {
          outcome = {
            ok: false,
            message: charResolution.error ?? "角色身份消歧校验未通过，请先完成角色消歧后再采纳。",
          };
          return;
        }
        valid = charResolution.proposal;
        const continuity = validateProposalContinuity(valid, before, input.episodeId);
        if (!continuity.ok) {
          outcome = { ok: false, continuityErrors: continuity.errors,
            message: "连戏场记校验未通过（已拦截写入）：" + continuity.errors[0]!.message };
          return;
        }

        // R15: Dialogue integrity + existing approval invalidation gate
        const dialogueInspection = inspectProposalDialogueApprovals(db, before, input.episodeId, valid);
        const conflicts = directorDialogueConflicts(valid, before, input.episodeId);
        const wrongSpeaker = conflicts.find(isWrongSpeakerConflict);
        if (wrongSpeaker) {
          outcome = { ok: false, message: `说话人需先更正：${wrongSpeaker.message}` };
          return;
        }
        if (
          (dialogueInspection.hasAdaptationsNeedingApproval || conflicts.length > 0) &&
          !input.allowDialogueAdaptation
        ) {
          const allConflictsAlreadyValid =
            conflicts.length > 0 && !dialogueInspection.hasAdaptationsNeedingApproval;
          if (!allConflictsAlreadyValid) {
            const prefix = dialogueInspection.hasInvalidatedApprovals
              ? "原对白改编批准已失效，请重新核对并由作者确认改编："
              : "对白与原文存在冲突，请先审阅并由作者确认改编：";
            outcome = {
              ok: false,
              message: `${prefix}${conflicts[0]?.message ?? "对白或拆句组合已变化"}`,
            };
            return;
          }
        }

        const now = new Date().toISOString();
        const prevScenes = before.scenes
          .filter((s) => s.episodeId === input.episodeId)
          .sort((a, b) => a.orderIndex - b.orderIndex);
        const prevShots = before.shots
          .filter((s) => s.episodeId === input.episodeId)
          .sort((a, b) => a.orderIndex - b.orderIndex);
        const prevShotIds = new Set(prevShots.map((s) => s.id));
        const prevTakes = before.takes.filter((t) => prevShotIds.has(t.shotId));

        const charNameToId = new Map<string, string>();
        const sceneNameToId = new Map<string, string>();
        const propNameToId = new Map<string, string>();
        for (const a of before.assets) {
          if (a.kind === "character" || a.kind === "scene" || a.kind === "prop") {
            if (a.kind === "character") charNameToId.set(a.name.trim(), a.id);
            if (a.kind === "scene") sceneNameToId.set(a.name.trim(), a.id);
            if (a.kind === "prop") propNameToId.set(a.name.trim(), a.id);
          }
        }
        for (const [name, assetId] of charResolution.explicitCharacterIdsByName.entries()) {
          charNameToId.set(name, assetId);
        }

        // QL-03 / F02: Strictly filter candidate assets so unresolved names never create fake characters
        const candidateAssets = valid.assets.filter((a) =>
          a.kind === "character" ? isValidCanonicalCharacterName(a.name) : a.name.trim().length >= 2,
        );
        for (const sc of valid.scenes) {
          for (const sh of sc.shots) {
            const spokenNames = [sh.speaker, ...(sh.dialogueTurns ?? []).map((turn) => turn.speaker)];
            for (const cName of [...sh.characters, ...spokenNames.filter((name) => name && name.trim() !== "旁白")]) {
              const clean = stripActionSpeechSuffix(cName);
              if (
                clean &&
                isValidCanonicalCharacterName(clean) &&
                !candidateAssets.some((a) => a.kind === "character" && a.name.trim() === clean)
              ) {
                candidateAssets.push({ kind: "character", name: clean, description: "" });
              }
            }
          }
        }

        const hasProvTable = Boolean(
          db.get<{ name: string }>(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'director_character_provenance'`,
          ),
        );

        const createdAssetIds: string[] = [];
        for (const item of candidateAssets) {
          const cleanName = item.name.trim();
          const typedMap =
            item.kind === "character"
              ? charNameToId
              : item.kind === "scene"
                ? sceneNameToId
                : propNameToId;
          if (!cleanName || typedMap.has(cleanName)) continue;
          const created = projects.createAsset(
            {
              projectId: input.projectId,
              kind: item.kind,
              name: cleanName,
              description: item.description,
            },
            { fileTracker },
          );
          typedMap.set(cleanName, created.id);
          createdAssetIds.push(created.id);

          if (item.kind === "character" && hasProvTable) {
            const provEntry = charResolution.approvedNewProvenanceByName.get(cleanName);
            if (provEntry) {
              db.run(
                `INSERT INTO director_character_provenance
                   (id, project_id, asset_id, character_name, provenance, resolution_action, created_at)
                 VALUES (?, ?, ?, ?, ?, 'create_character', ?)`,
                `cprov_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
                input.projectId,
                created.id,
                cleanName,
                provEntry.provenance,
                now,
              );
            }
          }
        }

        // Write undo snapshot INSIDE the transaction AFTER all validations pass
        const undoSnapshot: PersistedDirectorUndoSnapshot = {
          projectId: input.projectId,
          episodeId: input.episodeId,
          createdAssetIds,
          scenes: prevScenes,
          shots: prevShots,
          takes: prevTakes,
          previousAppliedScriptDigest: targetEp.appliedScriptDigest ?? null,
        };
        saveDirectorUndoSnapshot(db, undoToken, undoSnapshot);

        // F02: 1-to-1 scene and shot matching by stable ID / unique verifiable anchor
        const matchedScenes = matchProposedScenesToExisting(valid.scenes, prevScenes);
        const flatProposed: FlatProposedShot[] = [];
        valid.scenes.forEach((sc, scIdx) => {
          for (const sh of sc.shots) {
            flatProposed.push({ flatIndex: flatProposed.length, sceneIndex: scIdx, shot: sh });
          }
        });
        const matchedByFlatIndex = matchProposedShotsToExisting(flatProposed, prevShots, {
          matchedSceneByIndex: matchedScenes,
        });

        const { appliedShotsForContinuity, keptShotIds, keptSceneIds, preservedShotsCount } =
          writeProposalScenes({
            valid, matchedScenes, db, input, dirPath, sceneNameToId, matchedByFlatIndex,
            charNameToId, charResolution, propNameToId, approvedFieldChoices, preservedCharacterAssetIds, now,
          });

        persistProposedShotContinuityInDb(db, input.projectId, dirPath, appliedShotsForContinuity, now);
        syncSceneContinuityStatesFromAppliedEpisode(db, input.projectId, input.episodeId, dirPath);

        // Archive takes of unmatched shots before deleting their records.
        let archivedTakesCount = 0;
        const prevShotById = new Map(prevShots.map((s) => [s.id, s]));
        for (const tk of prevTakes) {
          if (keptShotIds.has(tk.shotId)) continue;
          const oldShot = prevShotById.get(tk.shotId);
          db.run(
            `INSERT INTO archived_takes (
               id, project_id, episode_id, original_shot_id, original_shot_title, original_scene_id,
               take_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info,
               duration_sec, reason, archived_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'director_reapply', ?)`,
            `arch_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
            input.projectId,
            input.episodeId,
            tk.shotId,
            oldShot?.title ?? "",
            oldShot?.sceneId ?? null,
            tk.id,
            tk.kind,
            tk.versionNumber,
            tk.mediaPath,
            tk.mediaSha256,
            tk.promptSnapshot,
            tk.providerInfo,
            tk.durationSec,
            now,
          );
          archivedTakesCount += 1;
        }

        const hasSplitTable = Boolean(
          db.get<{ name: string }>(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'director_split_dialogue_approvals'`,
          ),
        );

        for (const oldShot of prevShots) {
          if (!keptShotIds.has(oldShot.id)) {
            if (oldShot.locked) throw new Error(`已锁定镜头「${oldShot.title}」不能被导演重拆删除，请先解锁后再应用提案。`);
            assertNoShotLinkedRows(db, oldShot.id);
            if (hasSplitTable) {
              db.run(`DELETE FROM director_split_dialogue_approvals WHERE shot_id = ?`, oldShot.id);
            }
            db.run(`DELETE FROM shots WHERE id = ?`, oldShot.id);
          }
        }
        for (const oldScene of prevScenes) {
          if (!keptSceneIds.has(oldScene.id)) db.run(`DELETE FROM scenes WHERE id = ?`, oldScene.id);
        }
        if (input.allowDialogueAdaptation && conflicts.length) {
          saveDirectorDialogueApprovals(db, input.projectId, input.episodeId, dirPath, conflicts, proposalId, now);
        }

        db.run(
          `INSERT INTO applied_director_proposals (proposal_id, project_id, episode_id, script_sha256, dependency_sha256, undo_token, applied_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          proposalId,
          input.projectId,
          input.episodeId,
          currentScriptSha,
          currentDepSha,
          undoToken,
          now,
        );
        db.run(
          `UPDATE episodes SET applied_script_digest = ? WHERE id = ?`,
          computeEpisodeScriptDigest(targetEp.scriptText),
          input.episodeId,
        );
        db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);

        if (hooks?.beforeCommit) {
          hooks.beforeCommit(db);
        }
        recordDirectorUndoPostApplyDigest(db, input.episodeId, undoToken);

        const assetNote =
          createdAssetIds.length > 0 ? `，自动建档 ${createdAssetIds.length} 个规范角色/场景` : "";
        const preserveNote =
          preservedShotsCount > 0 ? `，按稳定锚点无损保留 ${preservedShotsCount} 镜已有版本与手修字幕` : "";
        const archiveNote =
          archivedTakesCount > 0 ? `，归档移除镜头 ${archivedTakesCount} 个历史素材` : "";
        outcome = {
          ok: true,
          undoToken,
          archivedTakesCount,
          message: `已增量合入导演拆镜提案${preserveNote}${archiveNote}${assetNote}（随时可一键撤销）`,
        };
      });

      fileTracker.commit();
    } catch (err) {
      fileTracker.cleanupOnRollback(db);
      if (err instanceof ShotLinkedDeletionError) {
        outcome = { ok: false, message: err.message };
        return;
      }
      throw err;
    }
  });

  if (!outcome) {
    return { ok: false, message: "拆镜提案未能写入，请重试。" };
  }
  const finalOutcome: ApplyDirectorResult = outcome;
  if (finalOutcome.ok) {
    return { ...finalOutcome, workspace: projects.openProject(input.projectId) };
  }
  return finalOutcome;
}
