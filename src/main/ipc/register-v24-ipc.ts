import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { resolveEffectiveSpeechTake, resolveShotTrimWindow } from "../../shared/media-selection";
import {
  ColorGradePresetSchema,
  V24_IPC_CHANNELS,
  type ExportFinishingPackInput,
  type ExportFinishingPackResponse,
  type HardwareEncoderProbeResult,
  type ShotSplitRestoreSnapshot,
} from "../../shared/types/v24-cinematics";
import { detectSpeechActivityWindows } from "../media/audio-contract";
import { probeMedia } from "../media/export-segment";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { exportStandardFinishingPack } from "../media/finishing-pack";
import { probeHardwareEncoders } from "../media/hw-encoder";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import type { ProjectStore } from "../storage/project-store";
import {
  duplicateShotInDb,
  reorderEpisodeShotsInDb,
  splitShotAtTimeInDb,
  unsplitShotInDb,
} from "../storage/shot-timeline-ops";

async function detectShotLocalSpeechWindows(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
): Promise<Array<{ start: number; end: number }> | undefined> {
  try {
    const ws = projects.openProject(projectId);
    const shot = ws.shots.find((s) => s.id === shotId);
    if (!shot) return undefined;
    if ((shot.dialogueCues?.length ?? 0) > 0) return undefined;
    if (!shot.dialogue.trim() && !shot.subtitle.trim()) return undefined;
    const speech = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
    if (!speech) return undefined;
    const speechAbs = resolveConfinedMediaPath(ws.dirPath, speech.mediaPath);
    if (!speechAbs || !existsSync(speechAbs)) return undefined;
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) return undefined;
    const probed = await probeMedia(speechAbs, ff.ffprobePath);
    const rawDur = Number(probed.format?.duration ?? speech.durationSec ?? 0);
    if (!Number.isFinite(rawDur) || rawDur <= 0.1) return undefined;
    const rawWins = await detectSpeechActivityWindows({
      audioPath: speechAbs,
      totalDurationSec: rawDur,
      ffmpegPath: ff.ffmpegPath,
      run: (cmd, args) => runMediaBinary(cmd, args),
    });
    const offset = Math.max(0, shot.speechOffsetSec ?? 0);
    const win = resolveShotTrimWindow(shot);
    const endCap =
      shot.speechTrimEndSec !== undefined &&
      shot.speechTrimEndSec !== null &&
      shot.speechTrimEndSec > offset
        ? Math.min(shot.speechTrimEndSec, offset + win.effectiveDurationSec)
        : offset + win.effectiveDurationSec;
    return rawWins
      .map((w) => ({
        start: Number(Math.max(0, w.start - offset).toFixed(3)),
        end: Number(Math.max(0, Math.min(endCap, w.end) - offset).toFixed(3)),
      }))
      .filter((w) => w.end - w.start > 0.04);
  } catch {
    return undefined;
  }
}

export function registerV24CinematicsIpc(deps: {
  projects: ProjectStore;
  getWindow: () => BrowserWindow | null;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
}): void {
  const handle = <Args extends unknown[], Result>(
    channel: string,
    fn: (...args: Args) => Promise<Result> | Result,
  ) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      deps.assertAuthorized(event);
      return fn(...(args as Args));
    });
  };

  handle(
    V24_IPC_CHANNELS.EPISODE_UPDATE_COLOR_GRADE,
    (input: { projectId: string; episodeId: string; colorGradePreset: string }) => {
      try {
        const preset = ColorGradePresetSchema.parse(input.colorGradePreset);
        const now = new Date().toISOString();
        deps.projects.withProjectDb(input.projectId, (db) => {
          const ep = db.get<{ id: string }>(`SELECT id FROM episodes WHERE id = ?`, input.episodeId);
          if (!ep) throw new Error("分集不存在");
          db.transaction(() => {
            db.run(
              `UPDATE episodes SET color_grade_preset = ?, updated_at = ? WHERE id = ?`,
              preset,
              now,
              input.episodeId,
            );
            db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
          });
        });
        return {
          ok: true,
          workspace: deps.projects.openProject(input.projectId),
          message: preset === "none" ? "已恢复原片直出色彩" : "已更新本集默认电影调色风格",
        };
      } catch (err) {
        return {
          ok: false,
          message: `保存分集调色失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(
    V24_IPC_CHANNELS.SHOT_REORDER,
    (input: { projectId: string; episodeId: string; orderedShotIds: string[] }) => {
      try {
        deps.projects.withProjectDb(input.projectId, (db) => {
          reorderEpisodeShotsInDb(db, input);
        });
        return {
          ok: true,
          workspace: deps.projects.openProject(input.projectId),
          message: "已更新镜头顺序",
        };
      } catch (err) {
        return {
          ok: false,
          message: `调整镜头顺序失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(
    V24_IPC_CHANNELS.SHOT_SPLIT,
    async (input: { projectId: string; shotId: string; splitOffsetSec: number }) => {
      try {
        const speechActivityWindows = await detectShotLocalSpeechWindows(
          deps.projects,
          input.projectId,
          input.shotId,
        );
        const res = deps.projects.withProjectDb(input.projectId, (db) =>
          splitShotAtTimeInDb(db, { ...input, speechActivityWindows }),
        );
        return {
          ok: true,
          workspace: deps.projects.openProject(input.projectId),
          firstShotId: res.firstShotId,
          secondShotId: res.secondShotId,
          snapshot: res.snapshot,
          subtitleAlignment: res.subtitleAlignment,
          message:
            res.subtitleAlignment === "needs_review"
              ? "已无损拆镜；当前镜头缺少逐词时间戳，前后段字幕已标为「待核对」，请核对后再正式出片（Ctrl+Z 可恢复）"
              : "已在播放头位置无损拆分为前后两镜（声画与字幕时间对齐，Ctrl+Z 可恢复）",
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  handle(
    V24_IPC_CHANNELS.SHOT_UNSPLIT,
    (input: {
      projectId: string;
      firstShotId: string;
      secondShotId: string;
      snapshot: ShotSplitRestoreSnapshot;
    }) => {
      try {
        deps.projects.withProjectDb(input.projectId, (db) => unsplitShotInDb(db, input));
        return {
          ok: true,
          workspace: deps.projects.openProject(input.projectId),
          message: "已撤销拆镜并恢复原镜头",
        };
      } catch (err) {
        return {
          ok: false,
          message: `撤销拆镜失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(
    V24_IPC_CHANNELS.SHOT_DUPLICATE,
    (input: { projectId: string; shotId: string }) => {
      try {
        const res = deps.projects.withProjectDb(input.projectId, (db) =>
          duplicateShotInDb(db, input),
        );
        return {
          ok: true,
          workspace: deps.projects.openProject(input.projectId),
          newShotId: res.newShotId,
          message: "已复制镜头并插入到下一位",
        };
      } catch (err) {
        return {
          ok: false,
          message: `复制镜头失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(
    V24_IPC_CHANNELS.MEDIA_PROBE_HW_ENCODER,
    async (): Promise<HardwareEncoderProbeResult> => {
      const ff = await probeFfmpegStatus();
      if (!ff.available || !ff.ffmpegPath) {
        return {
          availableEncoders: ["libx264"],
          selectedAutoEncoder: "libx264",
          label: "CPU 确定性软编（libx264）",
          probedAt: new Date().toISOString(),
        };
      }
      return probeHardwareEncoders(ff.ffmpegPath);
    },
  );

  handle(
    V24_IPC_CHANNELS.MEDIA_EXPORT_FINISHING_PACK,
    async (input: ExportFinishingPackInput): Promise<ExportFinishingPackResponse> => {
      try {
        const projectDir = deps.projects.resolveProjectDir(input.projectId);
        if (!projectDir) return { ok: false, message: "找不到作品目录" };
        const workspace = deps.projects.openProject(input.projectId);
        const ep = workspace.episodes.find((e) => e.id === input.episodeId);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const safeEp = (ep?.title ?? "episode").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 32);
        const targetDir = path.join(projectDir, "exports", `finishing-${safeEp}-${stamp}`);
        mkdirSync(targetDir, { recursive: true });
        const pack = await exportStandardFinishingPack({
          workspace,
          projectDir,
          episodeId: input.episodeId,
          targetDir,
          fps: input.fps ?? "30/1",
        });
        return {
          ok: pack.ok,
          packDir: pack.packDir,
          fcpxmlPath: pack.fcpxmlPath,
          otioPath: pack.otioPath,
          assPath: pack.assPath,
          mediaCount: pack.mediaFiles.length,
          message: pack.message,
        };
      } catch (err) {
        return {
          ok: false,
          message: `导出精剪素材包失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );
}
