import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isEpisodeFrozen } from "../../shared/rework-impact";
import { RHYTHM_SOURCE, rhythmPlan, rhythmReceipt, rhythmSvg, type RhythmCardsInput, type RhythmCardsReply } from "../../shared/rhythm-cards";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { ExclusiveAssetFileTracker } from "./exclusive-file-staging";
import { readWorkspaceFromDb } from "./project-reader";
import type { ProjectStore } from "./project-store";
import { assertShotUnlocked } from "./shot-lock-ops";
import type { SqliteDriver } from "./sqlite-driver";

const id = z.string().min(1).max(200);
const request = z.discriminatedUnion("action", [
  z.object({
    projectId: id, episodeId: id, action: z.literal("fill"),
    targets: z.array(z.object({ id, updatedAt: z.string().min(1) }).strict()).min(1),
  }).strict(),
  z.object({
    projectId: id, episodeId: id, action: z.literal("undo"), batchId: z.string().regex(/^[a-f0-9]{20}$/),
  }).strict(),
]);

const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function ownership(shot: Shot, takeId: string, created: string, batch: string, size: number) {
  return digest(JSON.stringify([shot.episodeId, shot.id, takeId, created, batch, size])).slice(0, 20);
}

function assertCardFile(dir: string, mediaPath: string, expected: string) {
  const path = join(dir, mediaPath);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536 || digest(readFileSync(path)) !== expected) {
    throw new Error("占位卡文件已变化，未改动分镜。");
  }
}

function addCards(db: SqliteDriver, ws: ProjectWorkspace, tracker: ExclusiveAssetFileTracker, shots: Shot[], now: string) {
  const batch = randomUUID().replaceAll("-", "").slice(0, 20);
  for (const shot of shots) {
    assertShotUnlocked(db, shot.id, "添加节奏卡");
    const takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const body = Buffer.from(rhythmSvg(shot, ws.project.aspectRatio), "utf8");
    const sha = digest(body);
    const owner = ownership(shot, takeId, now, batch, shots.length);
    const file = `rhythm-${batch}-${shots.length}-${owner}-${sha.slice(0, 24)}.svg`;
    const asset = tracker.writeExclusiveAsset(ws.dirPath, file, body);
    if (!asset.createdExclusively) throw new Error("临时图卡文件重名，本批未添加。");
    assertCardFile(ws.dirPath, asset.mediaPath, sha);
    // Preview can use an unselected card. Do not touch shot, approval, generation or selection fields.
    db.run(
      `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, created_at)
       VALUES (?, ?, 'image', 1, ?, ?, '', ?, 0, ?)`,
      takeId, shot.id, asset.mediaPath, sha, RHYTHM_SOURCE, now,
    );
  }
  return `已补 ${shots.length} 镜节奏占位，只用于本地试片。`;
}

function removeCards(db: SqliteDriver, ws: ProjectWorkspace, group: ReturnType<typeof rhythmPlan>["batches"][number]) {
  const { takes, count, id } = group;
  if (count !== takes.length || new Set(takes.map(t => t.shotId)).size !== count) {
    throw new Error("本批镜头已复制、删除或移动，无法整批撤回。");
  }
  const byId = new Map(ws.shots.map(s => [s.id, s]));
  const selected = new Set(ws.shots.map(s => s.selectedImageTakeId));
  const endings = new Set(ws.shots.map(s => s.endFrameMediaPath));
  for (const take of takes) {
    const shot = byId.get(take.shotId);
    const info = rhythmReceipt(take);
    if (!shot || !info || info.count !== count || info.owner !== ownership(shot, take.id, take.createdAt, id, count)
      || take.isSelected || take.jobId || take.favorite || take.rating || take.rejected || take.promptSnapshot
      || take.versionNumber !== 1 || !take.mediaSha256 || !take.mediaSha256.startsWith(info.digest)
      || selected.has(take.id) || endings.has(take.mediaPath)) {
      throw new Error("本批图卡已被修改或引用，未撤回任何版本。");
    }
    assertShotUnlocked(db, shot.id, "撤回本批节奏卡");
    assertCardFile(ws.dirPath, take.mediaPath, take.mediaSha256);
  }
  // A take could be referenced by a saved edit or a duplicate. Never unlink files
  // on undo. They remain eligible for the normal, separately reviewed cleanup.
  for (const take of takes) {
    const result = db.run(
      "DELETE FROM takes WHERE id=? AND shot_id=? AND kind='image' AND is_selected=0 AND media_path=? AND media_sha256=?",
      take.id, take.shotId, take.mediaPath, take.mediaSha256,
    );
    if (Number(result.changes) !== 1) throw new Error("图卡已变化，整批撤回已取消。");
  }
  return `已撤回本批 ${count} 张节奏卡，保留镜头内容、声音及其他版本。`;
}

export function manageRhythmCards(projects: ProjectStore, raw: RhythmCardsInput): RhythmCardsReply {
  const input = request.parse(raw);
  const message = projects.withProjectDb(input.projectId, (db, dir) => {
    const tracker = new ExclusiveAssetFileTracker();
    try {
      const result = db.transaction(() => {
        const ws = readWorkspaceFromDb(db, input.projectId, dir);
        if (!ws.episodes.some(e => e.id === input.episodeId && e.projectId === input.projectId)) {
          throw new Error("分集不属于当前作品。");
        }
        if (isEpisodeFrozen(ws, input.episodeId)) throw new Error("本集已签核或交付，无法改变节奏卡。");
        const assets = join(dir, "assets");
        if (lstatSync(assets).isSymbolicLink() || realpathSync.native(assets) !== join(realpathSync.native(dir), "assets")) {
          throw new Error("素材目录有变化，请先核对作品目录。");
        }
        const plan = rhythmPlan(ws, input.episodeId);
        const now = new Date().toISOString();
        let notice: string;
        if (input.action === "fill") {
          const vacancies = new Map(plan.vacant.map(s => [s.id, s]));
          const targets = input.targets.map(target => {
            const shot = vacancies.get(target.id);
            if (!shot || target.updatedAt !== shot.updatedAt) throw new Error("画面、锁定或镜头内容已变，请重新核对空镜。");
            vacancies.delete(target.id);
            return shot;
          });
          notice = addCards(db, ws, tracker, targets, now);
        } else {
          const group = plan.batches.find(g => g.id === input.batchId);
          if (!group) throw new Error("当前分集没有待撤回的这批图卡。");
          notice = removeCards(db, ws, group);
        }
        db.run("UPDATE projects SET updated_at=? WHERE id=?", now, input.projectId);
        return notice;
      });
      tracker.commit();
      return result;
    } catch (error) {
      tracker.cleanupOnRollback(db);
      throw error;
    }
  });
  return { ok: true, message, workspace: projects.openProject(input.projectId) };
}
