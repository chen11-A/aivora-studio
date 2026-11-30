import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  ColorGradePresetSchema,
  V24_IPC_CHANNELS,
  type ExportFinishingPackInput,
  type ExportFinishingPackResponse,
  type HardwareEncoderProbeResult,
  type ShotSplitRestoreSnapshot,
} from "../../shared/types/v24-cinematics";
import { probeFfmpegStatus } from "../media/ffmpeg-locator";
import { exportStandardFinishingPack } from "../media/finishing-pack";
import { probeHardwareEncoders } from "../media/hw-encoder";
import type { ProjectStore } from "../storage/project-store";
import {
  duplicateShotInDb,
  reorderEpisodeShotsInDb,
  splitShotAtTimeInDb,
  unsplitShotInDb,
} from "../storage/shot-timeline-ops";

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
    (input: { projectId: string; shotId: string; splitOffsetSec: number }) => {
      try {
        const res = deps.projects.withProjectDb(input.projectId, (db) =>
          splitShotAtTimeInDb(db, input),
        );
        return {
          ok: true,
          workspace: deps.projects.openProject(input.projectId),
          firstShotId: res.firstShotId,
          secondShotId: res.secondShotId,
          snapshot: res.snapshot,
          message: "已在播放头位置无损拆分为前后两镜（声画连续，Ctrl+Z 可恢复）",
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
