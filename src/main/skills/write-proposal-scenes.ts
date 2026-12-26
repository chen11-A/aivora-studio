import { propIdentity } from "../../shared/prop-identity";
import type { CharacterDisambiguationResolutionResult } from "./director-character-identity";
import { randomUUID } from "node:crypto";

import { matchProposedScenesToExisting, matchProposedShotsToExisting, resolveMergedSubtitle } from "../../shared/shot-matcher";

import { type DirectorProposal, type DirectorProposedShot } from "../../shared/types/jobs";

import { readWorkspaceFromDb } from "../storage/project-reader";

import type { SqliteDriver } from "../storage/sqlite-driver";
import { stripActionSpeechSuffix } from "./cast-extractor";
import { persistSceneLocationZoneInDb } from "./director-apply-continuity";



export function writeProposalScenes({
  valid, matchedScenes, db, input, dirPath, sceneNameToId, matchedByFlatIndex,
  charNameToId, charResolution, approvedFieldChoices, preservedCharacterAssetIds, now,
}: {
  valid: DirectorProposal;
  matchedScenes: ReturnType<typeof matchProposedScenesToExisting>;
  db: SqliteDriver;
  input: { projectId: string; episodeId: string };
  dirPath: string;
  sceneNameToId: Map<string, string>;
  matchedByFlatIndex: ReturnType<typeof matchProposedShotsToExisting>;
  charNameToId: Map<string, string>;
  charResolution: CharacterDisambiguationResolutionResult;
  propNameToId: Map<string, string>;
  approvedFieldChoices: Record<string, "keep" | "proposal">;
  preservedCharacterAssetIds: Record<string, string[]>;
  now: string;
}) {
  const keptSceneIds = new Set<string>();
  const keptShotIds = new Set<string>();
  const appliedShotsForContinuity: Array<{ shotId: string; proposed: DirectorProposedShot }> = [];
  let preservedShotsCount = 0;
  let globalShotIdx = 0;

  const assets = readWorkspaceFromDb(db, input.projectId, dirPath).assets;
  const ids = propIdentity(assets);
  valid.scenes.forEach((sc, scIdx) => {
    const existingScene = matchedScenes.get(scIdx);
    const scId = existingScene?.id ?? `sc_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    keptSceneIds.add(scId);
    const allSceneAssets = assets.filter(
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

    for (const proposed of sc.shots) {
      const sh = structuredClone(proposed);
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
      const propIds: string[] = [];
      if (!existingShot?.locked) {
        for (const snap of [sh.continuityIn, sh.continuityOut]) {
          if (!snap?.propHolders) continue;
          snap.propHolders = snap.propHolders.map(p => {
            const bound = ids.ownership(p);
            if (!bound) throw new Error("道具或持有人同名或 ID 不匹配，请先核对「" + p.propName + "」的双方身份。");
            if (bound.propAssetId && !propIds.includes(bound.propAssetId)) propIds.push(bound.propAssetId);
            return bound;
          });
        }
        if (sh.allowedChanges) sh.allowedChanges = sh.allowedChanges.map(change => {
          const bound = ids.transfer(change);
          if (!bound) throw new Error("道具交接双方或道具 ID 不明确，暂不能采用。");
          return bound;
        });
        for (const name of extraPropNames) {
          const id = ids.identify("prop", name);
          if (id === null) throw new Error("多件道具同名，请先明确「" + name + "」的身份。");
          if (id && !propIds.includes(id)) propIds.push(id);
        }
      }
      const hasDlg = Boolean(sh.dialogue.trim());
      const cleanSpeaker = sh.speaker.trim();
      const speakerStatus =
        sh.speakerStatus ?? (hasDlg ? (cleanSpeaker ? "confirmed" : "unconfirmed") : "none");
      const speakerAssetId =
        speakerStatus === "confirmed" && cleanSpeaker && cleanSpeaker !== "旁白"
          ? (sh.speakerAssetId ?? charNameToId.get(cleanSpeaker) ?? null)
          : null;
      const turns = sh.dialogueTurns?.map((turn) => ({
        ...turn,
        speakerAssetId: turn.speakerAssetId ?? charNameToId.get(turn.speaker.trim()) ?? null,
      }));
      const sourceSpanJson = sh.sourceSpan ? JSON.stringify(sh.sourceSpan) : null;
      const nextShotAnchor = sh.sourceAnchor?.trim() || existingShot?.sourceAnchor || null;
      const keyBeatInt = sh.keyBeat ? 1 : 0;
      const keyBeatReason = sh.keyBeatReason ?? "";
      const videoPlanMode = sh.videoPlanMode ?? "paid_video";

      if (existingShot) {
        keptShotIds.add(existingShot.id);
        preservedShotsCount += 1;
        if (existingShot.locked) {
          if (existingShot.sceneId !== scId || existingShot.orderIndex !== idx) throw new Error("已锁定镜头不能被导演重拆移动，请先解锁。");
          continue;
        }
        appliedShotsForContinuity.push({ shotId: existingShot.id, proposed: sh });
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
        const sameDialogue = sh.dialogue === existingShot.dialogue && cleanSpeaker === existingShot.speaker &&
          speakerAssetId === existingShot.speakerAssetId;
        const writtenTurns = turns ?? (sameDialogue ? existingShot.dialogueTurns : undefined);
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
          sameDialogue ? existingShot.speechStyle ?? "" : "",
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
          JSON.stringify(writtenTurns ?? []),
          now,
          existingShot.id,
        );
      } else {
        const shId = `sh_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
        keptShotIds.add(shId);
        appliedShotsForContinuity.push({ shotId: shId, proposed: sh });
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
  return { appliedShotsForContinuity, keptShotIds, keptSceneIds, preservedShotsCount };
}
