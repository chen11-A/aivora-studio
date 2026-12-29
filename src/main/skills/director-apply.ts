import { randomUUID } from "node:crypto";
import type { ProjectWorkspace } from "../../shared/types/domain";
import {
  ScreenwriterOutlineProposalSchema,
  type ScreenwriterOutlineProposal,
} from "../../shared/types/story-pipeline";
import { ExclusiveAssetFileTracker } from "../storage/exclusive-file-staging";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { ProjectStore } from "../storage/project-store";
import { isValidCanonicalCharacterName } from "./cast-extractor";
import { splitNovelParagraphs } from "./screenwriter-outline";
import { screenplayTargetSeconds } from "../../shared/screenplay-writing";

export { applyDirectorProposalToDb, type ApplyDirectorResult } from "./director-apply-proposal";
export {
  inspectDirectorUndoStatus,
  migrateLegacyDirectorUndoToReadOnly,
  undoDirectorApplyInDb,
} from "./director-undo-service";

/**
 * Applies a Screenwriter Outline proposal (QL-01) into SQLite inside a single transaction
 * guarded by ExclusiveAssetFileTracker (DB2): creates/updates episodes, writes ordered scene
 * intervals (`paragraph_start`, `paragraph_end`), and registers canonical assets.
 */
export function applyScreenwriterOutlineToDb(
  projects: ProjectStore,
  input: {
    projectId: string;
    outline: ScreenwriterOutlineProposal;
    replaceEmptyFirstEpisode?: boolean;
    replaceEpisodeId?: string | null;
    expectedScriptText?: string;
  },
): { ok: boolean; workspace?: ProjectWorkspace; createdEpisodeIds: string[]; message: string } {
  if (input.outline.assets?.some((item) => !["character", "scene", "prop"].includes(item.kind))) {
    return { ok: false, createdEpisodeIds: [], message: "分场提案中有未识别的资产类型，请核对后再建档。" };
  }
  const valid = ScreenwriterOutlineProposalSchema.parse(input.outline);
  const createdEpisodeIds: string[] = [];
  let createdAssetsCount = 0;
  let preservedEpisodeId: string | null = null;
  const fileTracker = new ExclusiveAssetFileTracker();

  try {
    projects.withProjectDb(input.projectId, (db, dirPath) => {
      try {
        db.transaction(() => {
          const before = readWorkspaceFromDb(db, input.projectId, dirPath);
          const now = new Date().toISOString();

          const requestedReplaceEp = input.replaceEpisodeId
            ? (before.episodes.find((e) => e.id === input.replaceEpisodeId) ?? null)
            : null;
          const reusableFirstEp =
            input.replaceEmptyFirstEpisode !== false
              ? requestedReplaceEp ??
                (before.episodes.length === 1 ? before.episodes[0]! : null)
              : null;

          if (input.replaceEpisodeId && !requestedReplaceEp) {
            throw new Error("原分集已不存在，请重新生成分场提案。");
          }
          if (reusableFirstEp && input.expectedScriptText !== undefined &&
              reusableFirstEp.scriptText !== input.expectedScriptText) {
            throw new Error("分集正文已修改，请重新生成分场提案。");
          }
          const existingShots = before.shots.filter((shot) => shot.episodeId === reusableFirstEp?.id);
          const seed = existingShots.length === 1 ? existingShots[0] : undefined;
          const seedTakes = before.takes.filter((take) => take.shotId === seed?.id);
          const keepSeed = !!seed && seed.title === "镜 01 · 开场定场" &&
            seedTakes.length === 1 && seedTakes[0]?.providerInfo === "初始画板" &&
            seed.selectedImageTakeId === seedTakes[0]?.id && seed.updatedAt === seedTakes[0]?.createdAt;
          if (reusableFirstEp && existingShots.length && !keepSeed) {
            const first = valid.episodes[0];
            if (valid.episodes.length === 1 && first &&
                screenplayTargetSeconds(first.scriptText) === screenplayTargetSeconds(reusableFirstEp.scriptText) &&
                JSON.stringify(splitNovelParagraphs(first.scriptText)) === JSON.stringify(splitNovelParagraphs(reusableFirstEp.scriptText))) {
              preservedEpisodeId = reusableFirstEp.id;
              return;
            }
            throw new Error("本集已有分镜，不能覆盖分场。请复制到新分集后再调整，以保留已有镜头。");
          }

          const assetsByKindAndName = new Map<string, string | null>();
          for (const a of before.assets) {
            if (a.kind === "character" || a.kind === "scene" || a.kind === "prop") {
              const key = `${a.kind}:${a.name.trim()}`;
              assetsByKindAndName.set(key, assetsByKindAndName.has(key) ? null : a.id);
            }
          }

          for (const item of valid.assets) {
            const cleanName = item.name.trim();
            const key = `${item.kind}:${cleanName}`;
            if (!cleanName || assetsByKindAndName.has(key)) continue;
            if (item.kind === "character" && !isValidCanonicalCharacterName(cleanName)) continue;
            const created = projects.createAsset(
              {
                projectId: input.projectId,
                kind: item.kind,
                name: cleanName,
                description: item.description,
              },
              { fileTracker },
            );
            assetsByKindAndName.set(key, created.id);
            createdAssetsCount += 1;
          }

          let nextOrder =
            before.episodes.reduce((max, ep) => Math.max(max, ep.orderIndex), -1) + 1;

          valid.episodes.forEach((epDraft, idx) => {
            const reuse = idx === 0 && reusableFirstEp !== null;
            const epId = reuse
              ? reusableFirstEp.id
              : `ep_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
            const orderIndex = reuse ? reusableFirstEp.orderIndex : nextOrder++;
            const oldSceneIds = reuse
              ? before.scenes.filter((s) => s.episodeId === epId).map((s) => s.id)
              : [];

            if (reuse) {
              db.run(
                `UPDATE episodes SET title = ?, script_text = ?, updated_at = ? WHERE id = ?`,
                epDraft.title,
                epDraft.scriptText,
                now,
                epId,
              );
            } else {
              db.run(
                `INSERT INTO episodes (id, project_id, order_index, title, script_text, source_anchors_json, updated_at)
                 VALUES (?, ?, ?, ?, ?, '[]', ?)`,
                epId,
                input.projectId,
                orderIndex,
                epDraft.title,
                epDraft.scriptText,
                now,
              );
            }
            createdEpisodeIds.push(epId);

            epDraft.scenes.forEach((scDraft, scIdx) => {
              const scId = `sc_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
              const locAssetId = scDraft.locationName
                ? (assetsByKindAndName.get(`scene:${scDraft.locationName.trim()}`) ?? null)
                : null;
              const relStart = Math.max(0, scDraft.paragraphStart - epDraft.paragraphStart);
              const relEnd = Math.max(relStart, scDraft.paragraphEnd - epDraft.paragraphStart);
              db.run(
                `INSERT INTO scenes (id, episode_id, order_index, title, location_asset_id, summary, paragraph_start, paragraph_end)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                scId,
                epId,
                scIdx,
                scDraft.title,
                locAssetId,
                scDraft.summary,
                relStart,
                relEnd,
              );
              if (reuse && scIdx === 0 && keepSeed) {
                // This is the untouched factory placeholder, not a user-edited shot.
                db.run(`UPDATE shots SET scene_id = ? WHERE id = ?`, scId, seed!.id);
              }
            });

            if (reuse && oldSceneIds.length > 0) {
              for (const oldId of oldSceneIds) {
                db.run(`DELETE FROM scenes WHERE id = ?`, oldId);
              }
            }
          });
          db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
        });
        fileTracker.commit();
      } catch (err) {
        fileTracker.cleanupOnRollback(db);
        throw err;
      }
    });

  } catch (error) {
    return { ok: false, createdEpisodeIds: [], message: error instanceof Error ? error.message : "写入分集失败。" };
  }

  const fresh = projects.openProject(input.projectId);
  if (preservedEpisodeId) {
    return { ok: true, workspace: fresh, createdEpisodeIds: [preservedEpisodeId], message: "正文未变，已保留原场次和所有分镜。" };
  }
  const totalScenes = valid.episodes.reduce((acc, e) => acc + e.scenes.length, 0);
  const assetNote = createdAssetsCount > 0 ? `，建档 ${createdAssetsCount} 个规范角色/场景` : "";
  return {
    ok: true,
    workspace: fresh,
    createdEpisodeIds,
    message: `已生成 ${valid.episodes.length} 集 · ${totalScenes} 场结构${assetNote}`,
  };
}
