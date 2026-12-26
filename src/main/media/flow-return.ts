import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ConfirmedVideoPacks } from "./confirmed-video-pack";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { type ProbedMediaInfo, resolveEffectiveVideoDurationSec } from "./stream-duration";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { importShotTakeInDb } from "../storage/media-import";
import type { ProjectStore } from "../storage/project-store";

const sha = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");
function regular(file: string, max = Number.MAX_SAFE_INTEGER) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size === 0 || stat.size > max) throw new Error("请选择有效的本地文件，不能使用链接。");
}

async function inspectClip(file: string) {
  regular(file);
  if (!/\.(mp4|mov|webm|m4v|mkv)$/i.test(file)) throw new Error("请选择本地视频文件。");
  const digest = sha256FileSyncChunked(file);
  const ff = await probeFfmpegStatus();
  if (!ff.ffprobePath) throw new Error("缺少 FFprobe，无法核实回片。");
  const { stdout } = await runMediaBinary(ff.ffprobePath, [
    "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm",
    "-select_streams", "V:0", "-show_streams", "-show_format", "-of", "json", file,
  ]);
  const info: ProbedMediaInfo = JSON.parse(stdout);
  const length = resolveEffectiveVideoDurationSec(info);
  if (!info.streams?.some(s => s.codec_type === "video" && s.width && s.height) || !length || length <= 0)
    throw new Error("回片没有可用的视频轨道。");
  return { digest, length };
}

export async function linkFlowReturn(projects: ProjectStore, packs: ConfirmedVideoPacks,
  target: { projectId: string; episodeId: string; shotId: string }, manifest: string, video: string,
  confirm: (detail: string, readOnly: boolean) => Promise<boolean>) {
  const { projectId, episodeId, shotId } = target;
  regular(manifest, 1024 * 1024);
  const raw = readFileSync(manifest);
  const data = JSON.parse(raw.toString("utf8"));
  const b = data?.binding;
  const legacy = b === undefined;
  if (!legacy && (b?.schema !== 1 || b.projectId !== projectId || b.episodeId !== episodeId ||
      b.shotId !== shotId || typeof b.flowExportOnly !== "boolean" || ![null, "draft", "final"].includes(b.qualityTier)))
    throw new Error("单镜包不属于当前作品、分集或镜头，未认领。");
  const rebuild = () => packs.rebuild(projectId, episodeId, shotId, legacy || b.flowExportOnly, b?.qualityTier ?? undefined);
  const verify = (built: Awaited<ReturnType<typeof rebuild>>) => {
    const expected = JSON.parse(String(built.files.get(built.nativeVideo.manifestFile)));
    if (legacy) delete expected.binding;
    if (!isDeepStrictEqual(expected, data) || sha256FileSyncChunked(manifest) !== sha(raw))
      throw new Error("单镜包与当前输入不一致。请核对模型、动作单、源镜和参考版本。");
    for (const [name, bytes] of built.files) {
      if (name === built.nativeVideo.manifestFile) continue;
      // File names come exclusively from locally rebuilt input, never the selected JSON.
      const file = path.join(path.dirname(manifest), name);
      regular(file);
      if (sha256FileSyncChunked(file) !== sha(bytes)) throw new Error("包内提示或参考文件已被替换。");
    }
  };
  const first = await rebuild();
  verify(first);
  const { digest, length } = await inspectClip(video);
  const prompt = first.plan.lockedInput.finalPrompt;
  const title = first.plan.shotTitle;
  const summary = [
    "目标镜头 " + title + " · " + shotId, "本地计划 " + data.model + " · " + data.durationSec + " 秒",
    "提示 " + prompt.split(/\r?\n/).length + " 行 · " + data.promptSha256.slice(0, 12),
    "首帧 " + (data.images.find((i: {role:string}) => i.role === "first_frame")?.sha256.slice(0, 12) ?? "无"),
    "动作单 " + (legacy ? "旧包未记录" : b.performance.used ? "已带入" : "未带入"),
    "回片 " + path.basename(video) + " · " + length.toFixed(2) + " 秒 · " + digest.slice(0, 12),
    "仅核对本地文件。无法证明网页使用了这些输入、实际模型或费用。",
  ].join("\n");
  const agreed = await confirm(summary, legacy);
  if (legacy || !agreed) return { ok: false, message: legacy ? "旧包内容已核对，缺少镜头绑定，未导入。" : "已取消关联。" };
  const final = await rebuild();
  projects.withProjectDb(projectId, (db, dir) => db.transaction(() => {
    verify(final);
    if (!db.get("SELECT s.id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE s.id=? AND e.id=? AND e.project_id=?", shotId, episodeId, projectId))
      throw new Error("目标镜头归属已改变。");
    if (sha256FileSyncChunked(video) !== digest) throw new Error("所选回片已改变。");
    importShotTakeInDb(db, dir, {
      ...target, kind: "video", sourceFilePath: video, durationSec: length, preserveExistingSelection: true,
      flowReturn: { expectedSha256: digest, prompt },
      providerInfoLabel: ["Flow 手动关联（云端未核实）", "计划 " + data.model, "包 " + sha(raw),
        "提示 " + data.promptSha256, "首帧 " + (data.images.find((i: {role:string}) => i.role === "first_frame")?.sha256 ?? "无"),
        "动作 " + (b.performance.used ? b.performance.digest ?? "已带入" : "无"),
        "上镜 " + (b.upstreamShotId ?? "无") + "/" + (b.upstreamTakeId ?? "无"), "输入 " + b.inputSha256].join(" · "),
    });
  }));
  return { ok: true, message: "已手动关联并加入视频候选，当前选版未改变。", workspace: projects.openProject(projectId) };
}
