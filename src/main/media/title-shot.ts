import { readingTarget } from "../../shared/reading-plan";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { isEpisodeFrozen } from "../../shared/rework-impact";
import type { TitleShotInput, TitleShotPlan, TitleShotReply } from "../../shared/title-shot";
import type { AspectRatio, ProjectWorkspace } from "../../shared/types/domain";
import { ExclusiveAssetFileTracker } from "../storage/exclusive-file-staging";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { ProjectStore } from "../storage/project-store";
import { assertShotUnlocked } from "../storage/shot-lock-ops";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { buildAssFilterArg, resolveBundledFontInfo } from "./font-locator";
import { compileOverlayCardToAssEvents } from "./overlay-ass";
import { generateSubtitles, videoDimensions } from "./subtitles";

const id = z.string().min(1).max(200);
const scope = { projectId: id, episodeId: id, shotId: id, requestId: z.string().uuid() };
const line = z.string().trim().refine(s => !/[{}\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s), "请使用不含控制符和标记的单行文字。");
const request = z.discriminatedUnion("action", [
  z.object({ ...scope, action: z.literal("preview"), updatedAt: id,
    plan: z.object({
      preset: z.enum(["chapter_title", "cliffhanger_outro"]),
      title: z.string().trim().min(1).max(14).pipe(line),
      subtitle: z.string().trim().max(24).pipe(line),
      tone: z.enum(["ink", "ember"]),
    }).strict(),
  }).strict(),
  z.object({ ...scope, action: z.literal("save"), token: z.string().uuid(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/), rightsConfirmed: z.literal(true),
  }).strict(),
  z.object({ ...scope, action: z.literal("cancel") }).strict(),
]);

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
type Preview = { basis: string; plan: TitleShotPlan; bytes: Buffer; sha256: string; token: string; expires: number };
const previews = new Map<string, Preview>();
const rendering = new Map<string, AbortController>();

function inspect(ws: ProjectWorkspace, input: TitleShotInput) {
  const shot = ws.shots.find(s => s.id === input.shotId && s.episodeId === input.episodeId);
  if (!shot || ws.project.id !== input.projectId || !ws.episodes.some(e => e.id === input.episodeId && e.projectId === input.projectId))
    throw new Error("无法核对本镜所属的作品和分集。");
  if (ws.readOnlyReason || shot.locked || isEpisodeFrozen(ws, input.episodeId))
    throw new Error("作品只读、镜头锁定或本集已签核，不能制作独立字幕镜头。");
  if (input.action === "preview" && shot.updatedAt !== input.updatedAt)
    throw new Error("镜头已更改，请重新查看。");
  const frames = Math.round(shot.durationSec * 30);
  if (frames < 30 || frames > 300 || Math.abs(frames / 30 - shot.durationSec) > 0.0001)
    throw new Error("本模板仅支持 1–10 秒且对齐 30 帧时间基的镜头。");
  if (shot.trimInSec || (shot.trimOutSec && shot.trimOutSec !== shot.durationSec) ||
      (shot.playbackRate ?? 1) !== 1 || shot.freezeTailSec || shot.overlayCard)
    throw new Error("本模板需要未裁切、未调速、无定格及包装卡的镜头。");
  const basis = digest(JSON.stringify([ws.dirPath, ws.project.id, ws.project.aspectRatio, shot,
    ws.takes.filter(t => t.shotId === shot.id).map(t => [t.id, t.mediaSha256]).sort()]));
  return { basis, frames, aspectRatio: ws.project.aspectRatio };
}

async function render(plan: TitleShotPlan, aspectRatio: AspectRatio, frames: number, signal: AbortSignal) {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) throw new Error("本机需要可用的 FFmpeg 与 FFprobe。");
  const [width, height] = videoDimensions(aspectRatio);
  const fontFamily = resolveBundledFontInfo().fontFamily;
  const ink = plan.tone === "ink";
  const card = { preset: plan.preset, title: plan.title, subtitle: plan.subtitle, startSec: 0,
    durationSec: frames / 30, accentColor: ink ? "#73D9CF" : "#FFBA75" };
  const extraAssEvents = compileOverlayCardToAssEvents({ card, startSec: 0, endSec: frames / 30, aspectRatio, fontFamily });
  const { ass } = generateSubtitles([], { aspectRatio, fontFamily, extraAssEvents });
  const cwd = mkdtempSync(join(tmpdir(), "aivora-title-"));
  try {
    writeFileSync(join(cwd, "layers.ass"), ass, { flag: "wx", mode: 0o600 });
    const background = "color=c=" + (ink ? "0x10242D" : "0x381D23") + ":s=" + width + "x" + height + ":r=30";
    await runMediaBinary(ff.ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-f", "lavfi", "-i", background,
      "-vf", buildAssFilterArg("layers.ass"), "-frames:v", String(frames), "-an", "-c:v", "libx264",
      "-pix_fmt", "yuv420p", "-crf", "16", "-threads", "2", "-preset", "fast", "-movflags", "+faststart", "card.mp4",
    ], { cwd, signal, timeoutMs: 60000 });
    const probe = await runMediaBinary(ff.ffprobePath, [
      "-v", "error", "-show_entries", "stream=codec_type,width,height,nb_frames,avg_frame_rate", "-of", "json", "card.mp4",
    ], { cwd, signal, timeoutMs: 10000 });
    const { streams } = JSON.parse(probe.stdout);
    if (streams?.length !== 1 || streams[0].codec_type !== "video" || streams[0].width !== width ||
        streams[0].height !== height || streams[0].avg_frame_rate !== "30/1" || Number(streams[0].nb_frames) !== frames)
      throw new Error("视频规格与模板不一致，已放弃本次试排。");
    const file = join(cwd, "card.mp4");
    const stat = lstatSync(file);
    if (!stat.isFile() || !stat.size || stat.size > 4 * 1024 * 1024) throw new Error("模板成片大小异常。");
    return readFileSync(file);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function save(projects: ProjectStore, input: Extract<TitleShotInput, { action: "save" }>, preview: Preview) {
  return projects.withProjectDb(input.projectId, (db, dir) => {
    const tracker = new ExclusiveAssetFileTracker();
    try {
      const takeId = db.transaction(() => {
        const { basis, frames, aspectRatio } = inspect(readWorkspaceFromDb(db, input.projectId, dir), input);
        if (basis !== preview.basis || digest(preview.bytes) !== input.sha256)
          throw new Error("素材或镜头已变化，请重新预览。");
        assertShotUnlocked(db, input.shotId, "保存本地模板镜头");
        const assets = join(dir, "assets");
        if (lstatSync(assets).isSymbolicLink() || realpathSync.native(assets) !== join(realpathSync.native(dir), "assets"))
          throw new Error("请先核对作品素材目录。");
        const found = db.get("SELECT id FROM takes WHERE shot_id=? AND kind='video' AND media_sha256=?", input.shotId, input.sha256);
        if (found) throw new Error("本镜已有完全相同的视频，无需重复保存。");
        const version = db.get<{ n: number }>("SELECT COALESCE(MAX(version_number),0)+1 AS n FROM takes WHERE shot_id=? AND kind='video'", input.shotId)!.n;
        const id = "tk_" + randomUUID().replaceAll("-", "").slice(0, 12);
        const asset = tracker.writeExclusiveAsset(dir, "title-" + id + ".mp4", preview.bytes);
        if (!asset.createdExclusively || digest(readFileSync(join(dir, asset.mediaPath))) !== input.sha256)
          throw new Error("视频文件冲突或写入不完整。");
        const now = new Date().toISOString();
        const receipt = JSON.stringify({ template: "title-shot-v1", plan: preview.plan, aspectRatio, fps: 30, frames,
          basis, sha256: input.sha256, audio: "silent", rightsConfirmedAt: now });
        db.run(`INSERT INTO takes (id,shot_id,kind,version_number,media_path,media_sha256,prompt_snapshot,provider_info,is_selected,duration_sec,created_at)
          VALUES (?,?,'video',?,?,?,?,?,0,?,?)`, id, input.shotId, version, asset.mediaPath, input.sha256, receipt,
          "本机模板 · 字幕镜头 · 30 fps · 静音", frames / 30, now);
        db.run("UPDATE projects SET updated_at=? WHERE id=?", now, input.projectId);
        return id;
      });
      tracker.commit();
      return takeId;
    } catch (error) {
      tracker.cleanupOnRollback(db);
      throw error;
    }
  });
}

export async function titleShot(projects: ProjectStore, raw: TitleShotInput): Promise<TitleShotReply> {
  const input = request.parse(raw);
  const key = JSON.stringify([input.projectId, input.episodeId, input.shotId, input.requestId]);
  if (input.action === "cancel") {
    rendering.get(key)?.abort();
    previews.delete(key);
    return { action: "cancel" };
  }
  if (input.action === "save") {
    const preview = previews.get(key);
    if (!preview || preview.expires <= Date.now() || preview.token !== input.token || preview.sha256 !== input.sha256)
      throw new Error("预览已失效，请重新渲染。");
    previews.delete(key);
    if (projects.openProject(input.projectId).readOnlyReason) throw new Error("作品已切换为只读。");
    const takeId = save(projects, input, preview);
    return { action: "save", workspace: projects.openProject(input.projectId), takeId };
  }
  if (rendering.size || previews.has(key)) throw new Error("已有渲染或重复请求，请稍后重试。");
  const { basis, aspectRatio, frames } = inspect(projects.openProject(input.projectId), input);
  const controller = new AbortController();
  rendering.set(key, controller);
  try {
    const bytes = await render(input.plan, aspectRatio, frames, controller.signal);
    if (controller.signal.aborted || basis !== inspect(projects.openProject(input.projectId), input).basis)
      throw new Error("已取消或镜头已变化，请重新试排。");
    const token = randomUUID();
    const sha256 = digest(bytes);
    const ttl = 5 * 60_000;
    if (previews.size >= 3) previews.delete(previews.keys().next().value!);
    previews.set(key, { basis, bytes, plan: input.plan, sha256, token, expires: Date.now() + ttl });
    setTimeout(() => { if (previews.get(key)?.token === token) previews.delete(key); }, ttl).unref();
    return { action: "preview", token, sha256, frames, videoUrl: "data:video/mp4;base64," + bytes.toString("base64"),
      summary: aspectRatio + " · 30 fps · " + frames + " 帧 · 静音 · " + input.plan.title +
        " · 阅读估计 " + readingTarget(input.plan.title + input.plan.subtitle) + " 秒，请核对实际显字时间。" };
  } finally {
    rendering.delete(key);
  }
}
