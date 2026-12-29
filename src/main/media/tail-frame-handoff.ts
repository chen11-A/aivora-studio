import { randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import {
  resolveShotEffectiveZone,
  resolveUpstreamAdoptedTakeForShot,
} from "../../shared/continuity-validator";
import {
  isVideoMediaPath,
  resolveActiveVisualTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import { resolveShotSeamState } from "../../shared/shot-seam-helpers";
import { isEpisodeFrozen } from "../../shared/rework-impact";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { readWorkspaceFromDb } from "../storage/project-reader";
import { isKnownSpatialImage } from "../storage/spatial-import-origin";
import type { ProjectStore } from "../storage/project-store";
import { extractVideoLastFrame } from "./frame-extractor";
import { resolveConfinedMediaPath } from "./media-protocol";
import { assertRealContactMedia } from "./spatial-origin";

export type TailFrameHandoffResult =
  | {
      ok: true;
      mediaPath: string;
      workspace: ProjectWorkspace;
      message: string;
      sourceTakeId: string;
      sourceTrimInSec: number;
      sourceTrimOutSec: number;
    }
  | {
      ok: false;
      message: string;
      blockedReason?: "cross_zone" | "missing_prev_video" | "first_shot" | "error";
    };

function checkHandoff(ws: ProjectWorkspace, target: Shot, previous: Shot, source: Take) {
  if (ws.readOnlyReason) throw Error("当前作品只读，不能替换首帧。");
  if (target.locked || isEpisodeFrozen(ws, target.episodeId))
    throw Error("本镜已锁定或本集已冻结，不能替换首帧。");
  if (source.shotId !== previous.id || source.id !== previous.selectedVideoTakeId ||
      source.kind !== "video" || source.rejected || source.candidateReview?.blocked ||
      source.candidateReview?.verdict?.marks.includes("fail"))
    throw Error("上镜采用版已标废、待返修或不可用，请重新审片。");
  const sha = source.mediaSha256?.toLowerCase();
  if (!sha || hashConfinedFile(ws.dirPath, source.mediaPath) !== sha)
    throw Error("上镜采用版缺少摘要、原片丢失或内容已变化，已保留本镜原首帧。");
  assertRealContactMedia(ws, sha, "video");
  return sha;
}

/**
 * Extracts the exact final frame from the previous shot's ADOPTED video take and ADOPTED trim window
 * ONLY when both shots share the same location zone and actually continue (no cross-zone jump).
 * Records `upstreamSeam` provenance onto the current shot's `seamState` so subsequent upstream
 * take switches mark ONLY this seam `needs_review` without overwriting any selected take.
 */
export async function extractPreviousShotTailFrame(input: {
  projects: ProjectStore;
  projectId: string;
  shotId: string;
}): Promise<TailFrameHandoffResult> {
  let scratch: string | undefined;
  try {
    const ws = input.projects.openProject(input.projectId);
    const curShot = ws.shots.find((s) => s.id === input.shotId);
    if (!curShot) return { ok: false, message: "当前镜头不存在。", blockedReason: "error" };

    const epShots = ws.shots
      .filter((s) => s.episodeId === curShot.episodeId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const curIdx = epShots.findIndex((s) => s.id === curShot.id);
    if (curIdx <= 0) {
      return {
        ok: false,
        message: "这是本集第一镜，没有上一镜可抽取尾帧。",
        blockedReason: "first_shot",
      };
    }

    const prevShot = epShots[curIdx - 1]!;
    const upstream = resolveUpstreamAdoptedTakeForShot(ws, curShot, true);
    if (upstream?.relationForbidsTail) return { ok: false, blockedReason: "error", message: upstream.seamNote ?? "镜头关系不支持继承尾帧。" };
    if (!upstream || !upstream.sameZone) {
      const prevZone = resolveShotEffectiveZone(ws, prevShot, "out");
      const curZone = resolveShotEffectiveZone(ws, curShot, "in");
      return {
        ok: false,
        blockedReason: "cross_zone",
        message: `上一镜「${prevShot.title}」（${prevZone.zoneLabel || "上一空间"}）与本镜「${curShot.title}」（${curZone.zoneLabel || "新空间"}）不在同一空间区域或存在换场声明，已拦截抽取上镜尾帧以防画面跳回旧场景。`,
      };
    }

    const prevTake = resolveActiveVisualTake(prevShot, ws.takes);
    if (!prevTake || !isVideoMediaPath(prevTake.mediaPath)) {
      return {
        ok: false,
        blockedReason: "missing_prev_video",
        message: `上一镜「${prevShot.title}」尚未选定成品视频，请先为上一镜生成或导入视频。`,
      };
    }
    const videoAbs = resolveConfinedMediaPath(ws.dirPath, prevTake.mediaPath);
    if (!videoAbs) {
      return { ok: false, message: "上一镜视频路径受限或无效。", blockedReason: "error" };
    }

    const sourceSha = checkHandoff(ws, curShot, prevShot, prevTake);
    // Probe and decode one verified private copy, even if the original is
    // swapped out and restored between the two asynchronous reads.
    scratch = await mkdtemp(join(tmpdir(), "aivora-handoff-"));
    const pinned = join(scratch, "source" + extname(videoAbs));
    await copyFile(videoAbs, pinned, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    if (sha256FileSyncChunked(pinned) !== sourceSha)
      throw Error("复制时上镜内容已变化，已保留本镜原首帧。");
    const prevWin = resolveShotTrimWindow(prevShot);
    const extracted = await extractVideoLastFrame({
      videoAbsPath: pinned,
      projectDir: scratch,
      aspectRatio: ws.project.aspectRatio,
      seekStartSec: prevWin.trimInSec,
      seekEndSec: prevWin.trimOutSec,
    });

    const frame = resolveConfinedMediaPath(scratch, extracted.mediaPath);
    if (!frame || extracted.mediaPath !== `assets/tail_${extracted.mediaSha256.slice(0, 16)}.png` ||
        sha256FileSyncChunked(frame) !== extracted.mediaSha256)
      throw Error("抽出的尾帧未通过内容核对，已保留本镜原首帧。");
    const now = new Date().toISOString();
    const takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const upstreamSeam = {
      targetFrameTakeId: takeId,
      sourceShotId: prevShot.id,
      sourceTakeId: prevTake.id,
      sourceTakeVersion: prevTake.versionNumber,
      sourceTakeSha256: sourceSha,
      sourceTrimInSec: prevWin.trimInSec,
      sourceTrimOutSec: prevWin.trimOutSec,
      status: "aligned" as const,
      updatedAt: now,
    };

    // Keep the selected image and its provenance atomic. Extracting a still does
    // not author an acting sheet or approve a previously stale one.
    const nextSeamState = { ...(resolveShotSeamState(curShot) ?? {}), upstreamSeam };
    input.projects.withProjectDb(input.projectId, (db, dir) => {
      db.transaction(() => {
        const live = readWorkspaceFromDb(db, input.projectId, dir);
        const target = live.shots.find(s => s.id === curShot.id);
        const previous = live.shots.find(s => s.id === prevShot.id);
        const source = previous && resolveActiveVisualTake(previous, live.takes);
        if (!target || !previous || !source || dir !== ws.dirPath ||
            live.project.aspectRatio !== ws.project.aspectRatio ||
            JSON.stringify(target) !== JSON.stringify(curShot) ||
            JSON.stringify(previous) !== JSON.stringify(prevShot) ||
            JSON.stringify(source) !== JSON.stringify(prevTake) ||
            JSON.stringify(resolveUpstreamAdoptedTakeForShot(live, target, true)) !== JSON.stringify(upstream))
          throw Error("抽帧时镜头、选版、审片依据或裁点发生变化，已保留本镜原首帧。");
        checkHandoff(live, target, previous, source);
        assertRealContactMedia(live, extracted.mediaSha256, "image");
        if (isKnownSpatialImage(db, dir, target.id, extracted.mediaSha256) ||
            isKnownSpatialImage(db, dir, previous.id, extracted.mediaSha256))
          throw Error("此帧与已知的空间预演图一致，不能承接为真实首帧。");
        const dest = join(dir, extracted.mediaPath);
        if (lstatSync(join(dir, "assets")).isSymbolicLink()) throw Error("作品素材目录已变化。");
        if (!existsSync(dest)) copyFileSync(frame, dest, constants.COPYFILE_EXCL);
        if (hashConfinedFile(dir, extracted.mediaPath) !== extracted.mediaSha256)
          throw Error("目标尾帧内容已变化，未替换原图或接缝。");
        const maxVer = db.get<{ v: number | null }>(
          `SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind = 'image'`,
          curShot.id,
        )?.v ?? 0;
        db.run(`UPDATE takes SET is_selected = 0 WHERE shot_id = ? AND kind = 'image'`, curShot.id);
        db.run(
          `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, created_at)
           VALUES (?, ?, 'image', ?, ?, ?, ?, ?, 1, ?)`,
          takeId,
          curShot.id,
          Number(maxVer) + 1,
          extracted.mediaPath,
          extracted.mediaSha256,
          curShot.visualPrompt,
          `承接上镜尾帧（${prevShot.title} v${prevTake.versionNumber} · ${prevWin.trimInSec.toFixed(2)}–${prevWin.trimOutSec.toFixed(2)}s）`,
          now,
        );
        db.run(
          `UPDATE shots SET selected_image_take_id = ?, seam_state_json = ?, updated_at = ? WHERE id = ?`,
          takeId,
          JSON.stringify(nextSeamState),
          now,
          curShot.id,
        );
        db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
      });
    });

    return {
      ok: true,
      mediaPath: extracted.mediaPath,
      workspace: input.projects.openProject(input.projectId),
      sourceTakeId: prevTake.id,
      sourceTrimInSec: prevWin.trimInSec,
      sourceTrimOutSec: prevWin.trimOutSec,
      message: `已抽取上一镜「${prevShot.title}」v${prevTake.versionNumber}（采用区间 ${prevWin.trimInSec.toFixed(2)}–${prevWin.trimOutSec.toFixed(2)}s）的真实尾帧并设为本镜首帧`,
    };
  } catch (err) {
    return {
      ok: false,
      blockedReason: "error",
      message: `抽取上镜尾帧失败：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
