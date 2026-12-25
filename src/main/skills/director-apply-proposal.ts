import { randomUUID } from "node:crypto";
import { z } from "zod";
import { validateProposalContinuity } from "../../shared/continuity-validator";
import type { DirectorCharacterResolution } from "../../shared/director-v33-types";
import { reviewPropContinuity } from "../../shared/prop-continuity";
import { computeEpisodeScriptDigest } from "../../shared/script-sync";
import {
  matchProposedScenesToExisting,
  matchProposedShotsToExisting,
  resolveMergedSubtitle,
  type FlatProposedShot,
} from "../../shared/shot-matcher";
import type { ContinuityValidationError } from "../../shared/types/continuity";
import { DialogueTurnSchema, type ProjectWorkspace } from "../../shared/types/domain";
import { DirectorProposalSchema, type DirectorProposal, type DirectorProposedShot } from "../../shared/types/jobs";
import { ExclusiveAssetFileTracker } from "../storage/exclusive-file-staging";
import {
  saveDirectorUndoSnapshot,
  type PersistedDirectorUndoSnapshot,
} from "../storage/project-maintenance";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { ProjectStore } from "../storage/project-store";
import { assertNoShotLinkedRows, ShotLinkedDeletionError } from "../storage/shot-linked-snapshot";
import type { SqliteDriver } from "../storage/sqlite-driver";
import { isValidCanonicalCharacterName, stripActionSpeechSuffix } from "./cast-extractor";
import {
  persistProposedShotContinuityInDb,
  persistSceneLocationZoneInDb,
  syncSceneContinuityStatesFromAppliedEpisode,
} from "./director-apply-continuity";
import { resolveDirectorCharacterIdentities } from "./director-character-identity";
import {
  directorDialogueConflicts,
  incompleteEndingMessage,
  inspectProposalDialogueApprovals,
  isWrongSpeakerConflict,
  saveDirectorDialogueApprovals,
} from "./director-dialogue-gate";
import { loadDirectorProposalBaseline } from "./director-proposal-baseline";
import { mergeDirectorProposalFields } from "./director-proposal-merge";
import { recordDirectorUndoPostApplyDigest } from "./director-undo-guard";
import type { ProposedShotWithTurns } from "./offline-shot-options";
import { computeEpisodeDependencySha256, computeScriptSha256 } from "./proposal-snapshot";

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
  const parsed = DirectorProposalSchema.parse(input.proposal);
  let valid: DirectorProposal = {
    ...parsed,
    scenes: parsed.scenes.map((sc, scIdx) => ({
      ...sc,
      shots: sc.shots.map((sh, shIdx) => {
        const rawTurns = (input.proposal.scenes[scIdx]?.shots[shIdx] as ProposedShotWithTurns | undefined)
          ?.dialogueTurns;
        const checkedTurns = rawTurns?.length
          ? z.array(DialogueTurnSchema).max(16).safeParse(rawTurns)
          : null;
        return checkedTurns?.success ? { ...sh, dialogueTurns: checkedTurns.data } : sh;
      }),
    })),
  };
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
  const continuityCheck = validateProposalContinuity(valid);
  const propCheck = reviewPropContinuity(valid);
  const propValidationErrors: ContinuityValidationError[] = propCheck.errors.map((err) => ({
    ...err,
    code: err.code === "UNJUSTIFIED_PROP_HAND_CHANGE" ? "UNDECLARED_PROP_TRANSFER" : err.code,
  }));
  const combinedContinuityErrors = [...continuityCheck.errors, ...propValidationErrors];
  if (combinedContinuityErrors.length > 0) {
    return {
      ok: false,
      continuityErrors: combinedContinuityErrors,
      message: `连戏场记校验未通过（已拦截写入）：${combinedContinuityErrors[0]!.message}`,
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
        if (currentScriptSha !== valid.targetScriptSha256) {
          outcome = {
            ok: false,
            stale: true,
            message:
              "剧本正文在生成提案后已被修改（含末句或空白变化），旧提案已失效并已拦截写入；现有镜头、Take 与草稿均保持不变，请重新生成提案。",
          };
          return;
        }

        const currentDepSha = computeEpisodeDependencySha256(before, input.episodeId);
        if (currentDepSha !== valid.targetDependencySha256) {
          const baseline = loadDirectorProposalBaseline(db, valid, input.projectId, input.episodeId);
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
            for (const cName of sh.characters) {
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

        const keptSceneIds = new Set<string>();
        const keptShotIds = new Set<string>();
        const appliedShotsForContinuity: Array<{ shotId: string; proposed: DirectorProposedShot }> = [];
        let preservedShotsCount = 0;
        let globalShotIdx = 0;

        valid.scenes.forEach((sc, scIdx) => {
          const existingScene = matchedScenes.get(scIdx);
          const scId = existingScene?.id ?? `sc_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
          keptSceneIds.add(scId);
          const allSceneAssets = readWorkspaceFromDb(db, input.projectId, dirPath).assets.filter(
            (a) => a.kind === "scene",
          );
          const resolveSceneAssetIdByTitle = (rawTitle: string): string | null => {
            const t = rawTitle.trim();
            if (!t) return null;
            const exact = allSceneAssets.filter((a) => a.name.trim() === t);
            if (exact.length === 1) return exact[0]!.id;
            if (exact.length > 1) return null;
            const contained = allSceneAssets
              .filter((a) => a.name.trim().length >= 2 && (t.includes(a.name.trim()) || a.name.trim().includes(t)))
              .sort((a, b) => b.name.trim().length - a.name.trim().length);
            if (contained.length === 1) return contained[0]!.id;
            if (
              contained.length > 1 &&
              contained.every((a) => contained[0]!.name.trim().includes(a.name.trim()))
            ) {
              return contained[0]!.id;
            }
            return null;
          };
          const locAssetId = sc.locationName?.trim()
            ? (resolveSceneAssetIdByTitle(sc.locationName) ?? sceneNameToId.get(sc.locationName.trim()) ?? existingScene?.locationAssetId ?? null)
            : (existingScene?.locationAssetId ?? resolveSceneAssetIdByTitle(sc.title) ?? null);
          const nextSceneAnchor = sc.sourceAnchor?.trim() || existingScene?.sourceAnchor || null;

          if (existingScene) {
            db.run(
              `UPDATE scenes SET order_index = ?, title = ?, location_asset_id = ?, summary = ?, paragraph_start = ?, paragraph_end = ?, source_anchor = ? WHERE id = ?`,
              scIdx,
              sc.title,
              locAssetId,
              sc.summary,
              sc.paragraphStart ?? existingScene.paragraphStart ?? 0,
              sc.paragraphEnd ?? existingScene.paragraphEnd ?? 0,
              nextSceneAnchor,
              scId,
            );
          } else {
            db.run(
              `INSERT INTO scenes (id, episode_id, order_index, title, location_asset_id, summary, paragraph_start, paragraph_end, source_anchor)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              scId,
              input.episodeId,
              scIdx,
              sc.title,
              locAssetId,
              sc.summary,
              sc.paragraphStart ?? 0,
              sc.paragraphEnd ?? 0,
              nextSceneAnchor,
            );
          }
          persistSceneLocationZoneInDb(db, scId, sc);

          for (const sh of sc.shots) {
            const idx = globalShotIdx++;
            const existingShot = matchedByFlatIndex.get(idx);
            const charIds = [
              ...new Set(
                sh.characters
                  .map((name) => charNameToId.get(stripActionSpeechSuffix(name)))
                  .filter((id): id is string => Boolean(id)),
              ),
            ];
            const extraPropNames = charResolution.extraPropNamesByShotIndex.get(idx) ?? [];
            const propNames = [
              ...(sh.continuityIn?.propHolders ?? []).map((p) => p.propName),
              ...(sh.continuityOut?.propHolders ?? []).map((p) => p.propName),
              ...extraPropNames,
            ];
            const propIds = [
              ...new Set(
                propNames
                  .map((n) => propNameToId.get(n.trim()))
                  .filter((id): id is string => Boolean(id)),
              ),
            ];
            const hasDlg = Boolean(sh.dialogue.trim());
            const cleanSpeaker = sh.speaker.trim();
            const speakerStatus =
              sh.speakerStatus ?? (hasDlg ? (cleanSpeaker ? "confirmed" : "unconfirmed") : "none");
            const speakerAssetId =
              speakerStatus === "confirmed" && cleanSpeaker && cleanSpeaker !== "旁白"
                ? (sh.speakerAssetId ?? charNameToId.get(cleanSpeaker) ?? null)
                : null;
            const sourceSpanJson = sh.sourceSpan ? JSON.stringify(sh.sourceSpan) : null;
            const nextShotAnchor = sh.sourceAnchor?.trim() || existingShot?.sourceAnchor || null;
            const keyBeatInt = sh.keyBeat ? 1 : 0;
            const keyBeatReason = sh.keyBeatReason ?? "";
            const videoPlanMode = sh.videoPlanMode ?? "paid_video";

            if (existingShot) {
              keptShotIds.add(existingShot.id);
              appliedShotsForContinuity.push({ shotId: existingShot.id, proposed: sh });
              preservedShotsCount += 1;
              const subtitleChoice = approvedFieldChoices[`${existingShot.id}:subtitle`];
              const mergedSubtitle =
                subtitleChoice === "keep"
                  ? existingShot.subtitle
                  : subtitleChoice === "proposal"
                    ? sh.subtitle || sh.dialogue
                    : resolveMergedSubtitle(sh, existingShot);
              const hasActiveTrim = existingShot.trimOutSec > existingShot.trimInSec + 0.2;
              const mergedDurationSec =
                hasActiveTrim && approvedFieldChoices[`${existingShot.id}:durationSec`] !== "proposal"
                  ? existingShot.durationSec
                  : sh.durationSec;
              const charChoice = approvedFieldChoices[`${existingShot.id}:characters`];
              const mergedCharIds = preservedCharacterAssetIds[existingShot.id]
                ? preservedCharacterAssetIds[existingShot.id]!
                : charChoice === "proposal"
                  ? charIds
                  : charIds.length > 0
                    ? charIds
                    : existingShot.characterAssetIds;
              const mergedPropIds =
                propIds.length > 0
                  ? [...new Set([...(existingShot.propAssetIds ?? []), ...propIds])]
                  : (existingShot.propAssetIds ?? []);
              const turns = (sh as ProposedShotWithTurns).dialogueTurns;
              db.run(
                `UPDATE shots SET
                   scene_id = ?, order_index = ?, title = ?, scale = ?, camera_move = ?,
                   duration_sec = ?, visual_prompt = ?, dialogue = ?, speech_style = ?, speaker = ?,
                   speaker_asset_id = ?, speaker_status = ?, subtitle = ?, source_span_json = ?,
                   source_anchor = ?, key_beat = ?, key_beat_reason = ?, video_plan_mode = ?,
                   character_asset_ids_json = ?, prop_asset_ids_json = ?, dialogue_turns_json = ?, updated_at = ?
                 WHERE id = ?`,
                scId,
                idx,
                sh.title,
                sh.scale,
                sh.cameraMove,
                mergedDurationSec,
                sh.visualPrompt,
                sh.dialogue,
                sh.dialogue === existingShot.dialogue && cleanSpeaker === existingShot.speaker ? existingShot.speechStyle ?? "" : "",
                cleanSpeaker,
                speakerAssetId,
                speakerStatus,
                mergedSubtitle,
                sourceSpanJson,
                nextShotAnchor,
                keyBeatInt,
                keyBeatReason,
                videoPlanMode,
                JSON.stringify(mergedCharIds),
                JSON.stringify(mergedPropIds),
                JSON.stringify(existingShot.dialogueTurns?.length ? existingShot.dialogueTurns : turns ?? []),
                now,
                existingShot.id,
              );
            } else {
              const shId = `sh_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
              keptShotIds.add(shId);
              appliedShotsForContinuity.push({ shotId: shId, proposed: sh });
              const turns = (sh as ProposedShotWithTurns).dialogueTurns;
              db.run(
                `INSERT INTO shots (
                   id, scene_id, episode_id, order_index, title, scale, camera_move, duration_sec,
                   visual_prompt, negative_prompt, dialogue, speaker, speaker_asset_id, speaker_status,
                   subtitle, source_span_json, source_anchor, key_beat, key_beat_reason, video_plan_mode,
                   character_asset_ids_json, prop_asset_ids_json, dialogue_turns_json, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                shId,
                scId,
                input.episodeId,
                idx,
                sh.title,
                sh.scale,
                sh.cameraMove,
                sh.durationSec,
                sh.visualPrompt,
                sh.dialogue,
                cleanSpeaker,
                speakerAssetId,
                speakerStatus,
                sh.subtitle || sh.dialogue,
                sourceSpanJson,
                nextShotAnchor,
                keyBeatInt,
                keyBeatReason,
                videoPlanMode,
                JSON.stringify(charIds),
                JSON.stringify(propIds),
                JSON.stringify(turns ?? []),
                now,
              );
            }
          }
        });
        persistProposedShotContinuityInDb(db, input.projectId, dirPath, appliedShotsForContinuity, now);
        syncSceneContinuityStatesFromAppliedEpisode(db, input.projectId, input.episodeId, dirPath);

        // F02: Archive takes of any removed/split/merged unmatched shots BEFORE deleting old shots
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
