import { randomUUID } from "node:crypto";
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
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { ProjectStore } from "../storage/project-store";
import { extractVideoLastFrame } from "./frame-extractor";
import { resolveConfinedMediaPath } from "./media-protocol";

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

    // Strictly extract from the previous shot's adopted trim window (not discarded tail outside trim!)
    const prevWin = resolveShotTrimWindow(prevShot);
    const extracted = await extractVideoLastFrame({
      videoAbsPath: videoAbs,
      projectDir: ws.dirPath,
      aspectRatio: ws.project.aspectRatio,
      seekStartSec: prevWin.trimInSec,
      seekEndSec: prevWin.trimOutSec,
    });

    const latest = input.projects.openProject(input.projectId);
    const latestShot = latest.shots.find((s) => s.id === curShot.id);
    const latestUpstream = latestShot && resolveUpstreamAdoptedTakeForShot(latest, latestShot, true);
    if (JSON.stringify(latestShot) !== JSON.stringify(curShot) ||
        JSON.stringify(latestUpstream) !== JSON.stringify(upstream) || latest.project.aspectRatio !== ws.project.aspectRatio) {
      return { ok: false, blockedReason: "error", message: "抽帧时镜头或裁点发生变化，已保留本镜原首帧。请重新抽取。" };
    }
    const now = new Date().toISOString();
    const takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const upstreamSeam = {
      targetFrameTakeId: takeId,
      sourceShotId: prevShot.id,
      sourceTakeId: prevTake.id,
      sourceTakeVersion: prevTake.versionNumber,
      sourceTakeSha256: prevTake.mediaSha256 ?? null,
      sourceTrimInSec: prevWin.trimInSec,
      sourceTrimOutSec: prevWin.trimOutSec,
      status: "aligned" as const,
      updatedAt: now,
    };

    // Keep the selected image and its provenance atomic. Extracting a still does
    // not author an acting sheet or approve a previously stale one.
    const nextSeamState = { ...(resolveShotSeamState(curShot) ?? {}), upstreamSeam };
    input.projects.withProjectDb(input.projectId, (db) => {
      const maxVer =
        db.get<{ v: number | null }>(
          `SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind = 'image'`,
          curShot.id,
        )?.v ?? 0;
      db.transaction(() => {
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
  }
}
