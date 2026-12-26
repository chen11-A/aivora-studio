import { guardEpisodeEdit } from "../storage/frozen-edit";
import { assertOrderEditable } from "../storage/order-permission";
import { dialog, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveShotTrimWindow } from "../../shared/media-selection";
import type { EpisodeSubtitleCue } from "../../shared/types/domain";
import {
  ColorGradePresetSchema,
  V24_IPC_CHANNELS,
  type ExportFinishingPackInput,
  type ExportFinishingPackResponse,
  type HardwareEncoderProbeResult,
} from "../../shared/types/v24-cinematics";
import { importEpisodeSrtText } from "../media/episode-srt-import";
import { probeFfmpegStatus } from "../media/ffmpeg-locator";
import { exportStandardFinishingPack } from "../media/finishing-pack";
import { probeHardwareEncoders } from "../media/hw-encoder";
import { alignSubtitleTextToSpeechWindows, detectShotLocalSpeechWindows } from "../media/subtitle-align";
import type { ProjectStore } from "../storage/project-store";
import {
  duplicateShotInDb,
  reorderEpisodeShotsInDb,
} from "../storage/shot-timeline-ops";
import type { ManualSplitUndo } from "../../shared/types/v24-ipc";
import { manualSplitBasis, splitWithJournal, unsplitWithJournal } from "../storage/manual-split-journal";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";

export function registerV24CinematicsIpc(deps: {
  projects: ProjectStore;
  getWindow: () => BrowserWindow | null;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
}): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);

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
            guardEpisodeEdit(db, input.projectId, input.episodeId);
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
          assertOrderEditable(deps.projects.openProject(input.projectId), input.episodeId, input.orderedShotIds);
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
        const basis = deps.projects.withProjectDb(input.projectId, db => manualSplitBasis(db, input));
        const speechActivityWindows = await detectShotLocalSpeechWindows(
          deps.projects,
          input.projectId,
          input.shotId,
          { skipIfHasExplicitCues: true },
        );
        const res = deps.projects.withProjectDb(input.projectId, (db) =>
          splitWithJournal(db, { ...input, speechActivityWindows }, basis),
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
      snapshot: ManualSplitUndo["snapshot"];
    }) => {
      try {
        deps.projects.withProjectDb(input.projectId, (db) => unsplitWithJournal(db, input));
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
        // Same finalized timeline as formal MP4 + Finishing Pack (speech-extended durations included).
        const prepared = await importEpisodeSrtText({
          projects: deps.projects,
          projectId: input.projectId,
          episodeId: input.episodeId,
          rawText,
        });
        if (!prepared.ok) {
          return { ok: false, message: prepared.message };
        }
        return {
          ok: true,
          workspace: deps.projects.openProject(input.projectId),
          matchedShotCount: prepared.coveredShotIds.length,
          cueCount: prepared.cues.length,
          crossShotCount: prepared.crossShotCount,
          clippedCount: prepared.clippedCount,
          droppedCount: prepared.droppedCount,
          message: prepared.message,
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
    V24_IPC_CHANNELS.EPISODE_SET_SUBTITLE_CUES,
    (input: { projectId: string; episodeId: string; subtitleCues?: EpisodeSubtitleCue[]; subtitleCutDigest?: string | null }) => {
      try {
        const cleaned = (input.subtitleCues ?? [])
          .map((c, idx) => ({
            id: typeof c.id === "string" && c.id.trim() ? c.id.trim() : `srt_${idx + 1}`,
            startSec: Number(Math.max(0, Number(c.startSec) || 0).toFixed(3)),
            endSec: Number(Math.max(0, Number(c.endSec) || 0).toFixed(3)),
            text: String(c.text ?? "").trim().slice(0, 400),
            ...(typeof c.speaker === "string" && c.speaker.trim()
              ? { speaker: c.speaker.trim().slice(0, 60) }
              : {}),
          }))
          .filter((c) => c.text.length > 0 && c.endSec > c.startSec + 0.02)
          .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
          .slice(0, 2000);
        const now = new Date().toISOString();
        deps.projects.withProjectDb(input.projectId, (db) => {
          db.transaction(() => {
            guardEpisodeEdit(db, input.projectId, input.episodeId);
            if (input.subtitleCues !== undefined) {
              db.run(
                `UPDATE episodes SET subtitle_cues_json = ?, updated_at = ? WHERE id = ?`,
                cleaned.length > 0 ? JSON.stringify(cleaned) : null,
                now,
                input.episodeId,
              );
            }
            if (input.subtitleCutDigest !== undefined) {
              db.run(`UPDATE episodes SET subtitle_cut_digest = ?, updated_at = ? WHERE id = ?`, input.subtitleCutDigest, now, input.episodeId);
            }
          });
        });
        return {
          ok: true,
          workspace: deps.projects.openProject(input.projectId),
          message: input.subtitleCues === undefined
            ? "已更新整集字幕时钟；未改动原字幕"
            : cleaned.length > 0
              ? `已更新整集 SRT 字幕轨（共 ${cleaned.length} 条）`
              : "已清除整集 SRT 字幕轨，恢复按镜字幕",
        };
      } catch (err) {
        return {
          ok: false,
          message: `更新整集字幕轨失败：${err instanceof Error ? err.message : String(err)}`,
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
        const pack = await exportStandardFinishingPack({
          projects: deps.projects,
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
