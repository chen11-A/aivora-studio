import path from "node:path";
import { resolveActiveVisualTake, resolveEffectiveSpeechTake } from "../../shared/media-selection";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { ShotFrameRequest, ShotFrameResult } from "../../shared/types/shot-review-frames";
import type { V33IpcDeps } from "../ipc/v33-ipc-deps";
import { readWorkspaceFromDb } from "../storage/project-reader";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { probeFfmpegStatus, runMediaBinaryBuffer } from "./ffmpeg-locator";
import { resolveConfinedMediaPath } from "./media-protocol";
import { mergedOutputSha256 } from "./multi-episode-queue";
import { presentationTimes, scanCrop, videoArgs, type ScanWindow } from "./short-occlusion-scan";

type Deps = Pick<V33IpcDeps, "projects" | "allowedRevealPaths" | "getWindow">;
class ReviewError extends Error {}
let reviewing = false;

function identify(ws: ProjectWorkspace, input: ShotFrameRequest) {
  const { target, projectId, shotId, snapshot } = input;
  const shot = ws.shots.find(s => s.id === shotId);
  if (!shot || ws.project.id !== projectId || computeEpisodeExportSnapshotDigest(ws, shot.episodeId) !== snapshot)
    throw new ReviewError("所选镜或剪辑版本已变化，请保存并重新打开复核。");
  if (target.mode === "source") {
    const take = resolveActiveVisualTake(shot, ws.takes);
    if (!take || take.kind !== "video" || take.id !== target.takeId || !take.mediaSha256)
      throw new ReviewError("请先采用本镜有文件摘要的视频。");
    const file = resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
    if (!file) throw new ReviewError("源视频已丢失或不在作品目录。");
    return { id: take.id, sha: take.mediaSha256, episodeId: shot.episodeId, file };
  }
  if (target.mode !== "preview" && target.mode !== "formal") throw new ReviewError("请选择复核对象。");
  const record = ws.deliveryRecords?.find(r => r.projectId === projectId && r.episodeId === shot.episodeId &&
    r.exportMode === target.mode && r.status === "published" && r.snapshotDigest === snapshot &&
    (target.recordId === undefined || target.recordId === r.id));
  if (!record) throw new ReviewError("本集当前剪辑没有对应的导出记录。请先导出所选版本。");
  return { id: record.id, sha: record.outputSha256, episodeId: shot.episodeId, file: record.outputPath };
}

// Imported project metadata is not permission to read an arbitrary absolute filename.
async function exportedFile(deps: Deps, ws: ProjectWorkspace, output: string) {
  const resolved = path.resolve(output);
  const confined = resolveConfinedMediaPath(ws.dirPath, path.relative(ws.dirPath, resolved).split(path.sep).join("/"));
  if (confined) return confined;
  if (deps.allowedRevealPaths.has(resolved)) return resolved;
  const win = deps.getWindow();
  if (!win) throw new ReviewError("请在桌面端指定导出文件。");
  const { dialog } = await import("electron");
  const chosen = await dialog.showOpenDialog(win, {
    title: "选择本集已导出的 MP4，核对文件摘要后才读取画面",
    properties: ["openFile"], filters: [{ name: "MP4", extensions: ["mp4"] }],
  });
  const file = chosen.filePaths[0];
  if (chosen.canceled || !file) throw new ReviewError("已取消复核。");
  return file;
}

async function thumbnails(bin: string, window: ScanWindow, times: number[]) {
  const filter = "scale=360:360:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1";
  const limit = 24 * 1024 * 1024;
  const result = await runMediaBinaryBuffer(bin, [...videoArgs(window, filter), "-c:v", "mjpeg",
    "-threads:v", "1", "-q:v", "4", "-f", "mjpeg", "pipe:1"], { maxBytes: limit, timeoutMs: 60000 });
  const pts = presentationTimes(result.stderr, window);
  if (pts.length !== times.length || pts.some((t, i) => t !== times[i]))
    throw new ReviewError("逐帧缩略图与筛查时码不符，不能确认覆盖。");
  const data = result.stdout;
  if (data.length >= limit) throw new ReviewError("逐帧画面超过 24 MB，请在剪辑时间轴分段核对。");
  const images: string[] = [];
  const marker = Buffer.from([0xff, 0xd9]);
  let offset = 0;
  while (offset < data.length && data[offset] === 0xff && data[offset + 1] === 0xd8) {
    const end = data.indexOf(marker, offset + 2);
    if (end < 0) break;
    images.push("data:image/jpeg;base64," + data.toString("base64", offset, end + 2));
    offset = end + 2;
  }
  if (offset !== data.length || images.length !== times.length)
    throw new ReviewError("逐帧画面数量不符，不能确认覆盖。");
  return images;
}

async function audioExcerpt(bin: string, window: ScanWindow) {
  const { stdout } = await runMediaBinaryBuffer(bin, ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
    "-ss", String(window.start), "-t", String(window.end - window.start), "-i", window.file, "-map", "0:a:0",
    "-vn", "-sn", "-dn", "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"],
    { maxBytes: 6_000_000, timeoutMs: 25000 });
  const mark = stdout.indexOf("data", 12);
  if (mark < 0 || mark + 8 >= stdout.length || stdout.length >= 6_000_000) return undefined;
  stdout.writeUInt32LE(stdout.length - 8, 4);
  stdout.writeUInt32LE(stdout.length - mark - 8, mark + 4);
  return "data:audio/wav;base64," + stdout.toString("base64");
}

export async function readShotReviewFrames(deps: Deps, input: ShotFrameRequest): Promise<ShotFrameResult> {
  if (reviewing) return { ok: false, message: "已有逐帧复核正在读取，请稍后重试。" };
  reviewing = true;
  try {
    const read = () => deps.projects.withProjectDb(input.projectId, (db, dir) =>
      readWorkspaceFromDb(db, input.projectId, dir));
    const ws = read();
    const ref = identify(ws, input);
    const mode = input.target.mode;
    const file = mode === "source" ? ref.file : await exportedFile(deps, ws, ref.file);
    if (!/^[a-f0-9]{64}$/i.test(ref.sha) || await mergedOutputSha256(file) !== ref.sha.toLowerCase())
      throw new ReviewError("文件与当前版本摘要不符，请重新选择或导出。");
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) throw new ReviewError("本地媒体引擎不可用。");
    for (const s of ws.shots.filter(s => s.episodeId === ref.episodeId)) {
      const voice = resolveEffectiveSpeechTake(s, ws.takes, ws.assets).take;
      if (voice && !resolveConfinedMediaPath(ws.dirPath, voice.mediaPath))
        throw new ReviewError("请先核对本集配音文件，当前无法确定镜头区间。");
    }
    const plan = await buildFinalizedEpisodeTimelinePlan({
      workspace: ws, episodeId: ref.episodeId, projectDir: ws.dirPath, ffprobePath: ff.ffprobePath,
    });
    const slot = plan.shots.find(s => s.shot.id === input.shotId)!;
    const { recordStartSec, recordEndSec, win } = slot;
    const start = mode === "source" ? win.trimInSec : recordStartSec;
    const end = mode === "source" ? win.trimOutSec : recordEndSec;
    const window = { file, start, end };
    const scan = await scanCrop(window);
    const images = await thumbnails(ff.ffmpegPath, window, scan.times);
    const audio = await audioExcerpt(ff.ffmpegPath, window).catch(() => undefined);
    if (await mergedOutputSha256(file) !== ref.sha.toLowerCase() ||
        JSON.stringify(identify(read(), input)) !== JSON.stringify(ref))
      throw new ReviewError("复核期间素材或导出版本变化，已放弃过时画面。");
    return { ok: true, mode, targetId: ref.id, sha256: ref.sha, snapshot: input.snapshot,
      fileStartSec: start, fileEndSec: end, recordStartSec, recordEndSec,
      playbackRate: win.playbackRate, images, audio, ...scan };
  } catch (error) {
    return { ok: false, message: error instanceof ReviewError ? error.message :
      "未能完整复核，请检查文件、裁点和媒体引擎。每镜最多 120 秒、4096 帧。" };
  } finally {
    reviewing = false;
  }
}
