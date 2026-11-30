import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveShotTrimWindow } from "../../shared/media-selection";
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
import { mapEpisodeSrtToShotCues, parseSrtCues } from "../media/srt-parser";
import { alignSubtitleTextToSpeechWindows, detectShotLocalSpeechWindows } from "../media/subtitle-align";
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
    async (input: { projectId: string; shotId: string; splitOffsetSec: number }) => {
      try {
        const speechActivityWindows = await detectShotLocalSpeechWindows(
          deps.projects,
          input.projectId,
          input.shotId,
          { skipIfHasExplicitCues: true },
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
    V24_IPC_CHANNELS.SHOT_AUTO_ALIGN_SUBTITLES,
    async (input: { projectId: string; shotId: string }) => {
      try {
        const ws = deps.projects.openProject(input.projectId);
        const shot = ws.shots.find((s) => s.id === input.shotId);
        if (!shot) return { ok: false, message: "镜头不存在" };
        const text = (shot.subtitle || shot.dialogue).trim();
        if (!text) return { ok: false, message: "当前镜头暂无字幕或对白文本" };
        const speechWins = await detectShotLocalSpeechWindows(
          deps.projects,
          input.projectId,
          input.shotId,
          { skipIfHasExplicitCues: false },
        );
        if (!speechWins || speechWins.length === 0) {
          return { ok: false, message: "未检测到有效配音语音段（请先为本镜生成或导入配音）" };
        }
        const win = resolveShotTrimWindow(shot);
        const cues = alignSubtitleTextToSpeechWindows({
          text,
          speechWindows: speechWins,
          shotDurationSec: win.effectiveDurationSec,
        });
        if (cues.length === 0) {
          return { ok: false, message: "配音语音段过短，未能生成有效字幕时间段" };
        }
        deps.projects.updateShot({
          projectId: input.projectId,
          shotId: input.shotId,
          subtitle: text,
          dialogueCues: cues,
          subtitleAlignmentStatus: "aligned",
        });
        const first = cues[0]!;
        const last = cues[cues.length - 1]!;
        return {
          ok: true,
          workspace: deps.projects.openProject(input.projectId),
          cues,
          message: `已按配音波形对齐字幕时间（${first.startSec.toFixed(1)}s ~ ${last.endSec.toFixed(1)}s，共 ${cues.length} 段）`,
        };
      } catch (err) {
        return {
          ok: false,
          message: `按配音对齐字幕失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(
    V24_IPC_CHANNELS.EPISODE_IMPORT_SRT_SUBTITLES,
    async (input: { projectId: string; episodeId: string; srtFilePath?: string }) => {
      try {
        let srtPath = input.srtFilePath?.trim() ?? "";
        if (!srtPath) {
          const dialogOpts = {
            title: "选择 SRT 字幕时间戳文件",
            properties: ["openFile"] as Array<"openFile">,
            filters: [{ name: "SRT 字幕文件", extensions: ["srt"] }],
          };
          const win = deps.getWindow();
          const picked = win
            ? await dialog.showOpenDialog(win, dialogOpts)
            : await dialog.showOpenDialog(dialogOpts);
          if (picked.canceled || !picked.filePaths[0]) {
            return { ok: false, message: "已取消导入 SRT 字幕" };
          }
          srtPath = picked.filePaths[0];
        }
        if (!existsSync(srtPath)) {
          return { ok: false, message: "指定的 SRT 文件不存在" };
        }
        const rawText = readFileSync(srtPath, "utf8");
        const parsedCues = parseSrtCues(rawText);
        if (parsedCues.length === 0) {
          return { ok: false, message: "未能从 SRT 文件解析出有效字幕时间段" };
        }
        const ws = deps.projects.openProject(input.projectId);
        const epShots = ws.shots
          .filter((s) => s.episodeId === input.episodeId)
          .sort((a, b) => a.orderIndex - b.orderIndex);
        const mapped = mapEpisodeSrtToShotCues({ epShots, srtCues: parsedCues });
        if (mapped.length === 0) {
          return { ok: false, message: "SRT 时间段未与当前分集镜头重叠，请检查分集时长" };
        }
        for (const item of mapped) {
          deps.projects.updateShot({
            projectId: input.projectId,
            shotId: item.shotId,
            subtitle: item.subtitle,
            dialogueCues: item.dialogueCues,
            subtitleAlignmentStatus: "aligned",
          });
        }
        return {
          ok: true,
          workspace: deps.projects.openProject(input.projectId),
          matchedShotCount: mapped.length,
          cueCount: parsedCues.length,
          message: `已导入 SRT 时间戳：共 ${parsedCues.length} 条字幕，已精确对齐至 ${mapped.length} 个镜头`,
        };
      } catch (err) {
        return {
          ok: false,
          message: `导入 SRT 失败：${err instanceof Error ? err.message : String(err)}`,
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
