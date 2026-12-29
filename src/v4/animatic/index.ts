import { createHash } from "node:crypto";
import { copyFile, realpath, stat } from "node:fs/promises";
import { COPYFILE_EXCL } from "node:constants";
import { dirname, join, resolve } from "node:path";
import { compileTimeline, ticksPerFrame } from "../timeline";
import { exportMp4, probeMedia } from "../media";
import type { ExportResult, MediaTools, ResolveMedia } from "../media";
import { checkAbort, fingerprint, LOCAL_INPUT_OPTIONS, publishNew, runMedia } from "../media/process";
import { writeCard } from "./card";

export type AnimaticReference = { assetId: string; sha256: string };
export type PlannedDialogue = { speakerId: string; text: string };
export type AnimaticShot = {
  sceneId: string;
  shotId: string;
  durationTick: number;
  reference?: AnimaticReference;
  dialogue: PlannedDialogue[];
};
export type AnimaticInput = {
  frameRate: { num: number; den: number };
  width: number;
  height: number;
  shots: AnimaticShot[];
};
export type AnimaticSpan = {
  sceneId: string;
  shotId: string;
  timelineStartTick: number;
  timelineEndTick: number;
  visual: "reference" | "placeholder";
  dialogue: PlannedDialogue[];
  reference?: AnimaticReference;
};
export type AnimaticResult = ExportResult & {
  basisDigest: string;
  shots: AnimaticSpan[];
  audio: "silent-planned-dialogue";
};

function inputSnapshot(input: AnimaticInput): AnimaticInput {
  const { width, height, frameRate, shots } = input;
  if (!Number.isSafeInteger(width) || width < 160 || width > 3840 || width % 2 ||
      !Number.isSafeInteger(height) || height < 90 || height > 3840 || height % 2) {
    throw new Error("分镜预演要求偶数画布，至少 160×90，最大 3840×3840");
  }
  const step = ticksPerFrame(frameRate);
  if (!Array.isArray(shots) || !shots.length) throw new Error("请先建立分镜");
  const ids = new Set<string>();
  let total = 0;
  return {
    width, height, frameRate: { num: frameRate.num, den: frameRate.den },
    shots: shots.map((shot) => {
      const { shotId, sceneId, durationTick, reference, dialogue } = shot;
      if (typeof shotId !== "string" || !shotId || ids.has(shotId) || typeof sceneId !== "string" || !sceneId) {
        throw new Error("镜头身份重复或缺失");
      }
      ids.add(shotId);
      if (!Number.isSafeInteger(durationTick) || durationTick <= 0 || durationTick % step) {
        throw new Error("镜头时长必须精确对齐项目帧");
      }
      total += durationTick;
      if (!Number.isSafeInteger(total)) throw new Error("预演时间轴超出范围");
      if (reference && (typeof reference.assetId !== "string" || !reference.assetId ||
          !/^[0-9a-f]{64}$/.test(reference.sha256))) throw new Error("参考素材缺少可验证身份");
      if (!Array.isArray(dialogue) || dialogue.some((line) =>
        typeof line.speakerId !== "string" || typeof line.text !== "string")) {
        throw new Error("计划对白格式无效");
      }
      return {
        sceneId, shotId, durationTick,
        ...(reference ? { reference: { assetId: reference.assetId, sha256: reference.sha256 } } : {}),
        dialogue: dialogue.map(({ speakerId, text }) => ({ speakerId, text })),
      };
    }),
  };
}

/** Only compare a current basis to label a prior candidate stale; never auto-adopt. */
export function animaticBasis(input: AnimaticInput): string {
  return createHash("sha256").update(JSON.stringify({ version: 1, ...inputSnapshot(input) })).digest("hex");
}

export function animaticSpans(input: AnimaticInput): AnimaticSpan[] {
  let cursor = 0;
  return inputSnapshot(input).shots.map(({ sceneId, shotId, durationTick, dialogue, reference }) => {
    const start = cursor;
    cursor += durationTick;
    return { sceneId, shotId, timelineStartTick: start, timelineEndTick: cursor,
      visual: reference ? "reference" : "placeholder", dialogue, ...(reference ? { reference } : {}) };
  });
}

async function verifiedSource(reference: AnimaticReference, resolver: ResolveMedia, signal?: AbortSignal): Promise<string> {
  checkAbort(signal);
  const path = await realpath(resolve(await resolver(reference.assetId)));
  if (!(await stat(path)).isFile() || (await fingerprint(path, signal)).sha256 !== reference.sha256) {
    throw new Error("参考素材已改变，预演未发布");
  }
  return path;
}

/** Local deterministic candidate. Real reference is a held still, never a final take.
 * No project edits, no generated speech; every frame bears a draft status label.
 */
export async function renderAnimatic(
  input: AnimaticInput, resolveAsset: ResolveMedia, outputPath: string,
  tools: MediaTools, signal?: AbortSignal,
): Promise<AnimaticResult> {
  input = inputSnapshot(input);
  const basisDigest = animaticBasis(input);
  const shots = animaticSpans(input);
  const { width, height, frameRate } = input;
  const fps = `${frameRate.num}/${frameRate.den}`;
  const step = ticksPerFrame(frameRate);
  let result: ExportResult | undefined;
  await publishNew(outputPath, ".mp4", signal, async (temporary) => {
    const files = dirname(temporary);
    const clipFiles = new Map<string, string>();
    const clips = [];
    const snapshots = new Map<string, { reference: AnimaticReference; path: string; streamIndex: number }>();
    for (const [index, span] of shots.entries()) {
      checkAbort(signal);
      const { reference } = span;
      const frameCount = (span.timelineEndTick - span.timelineStartTick) / step;
      const card = join(files, `card-${index}.ppm`);
      const still = join(files, `still-${index}.png`);
      const clip = join(files, `clip-${index}.mp4`);
      const bandHeight = await writeCard(card, width, height, index + 1, !!reference);
      const common = ["-hide_banner", "-nostdin", "-loglevel", "error", "-n"];
      if (reference) {
        const key = JSON.stringify(reference);
        let source = snapshots.get(key);
        if (!source) {
          const path = join(files, `reference-${snapshots.size}.media`);
          await copyFile(await verifiedSource(reference, resolveAsset, signal), path, COPYFILE_EXCL);
          if ((await fingerprint(path, signal)).sha256 !== reference.sha256) throw new Error("参考素材已改变，预演未发布");
          const probe = await probeMedia(path, tools, signal);
          const streamIndex = (probe.image ?? probe.video)?.streamIndex;
          if (streamIndex === undefined) throw new Error("请选择图片或视频画面作为静态参考");
          source = { reference, path, streamIndex };
          snapshots.set(key, source);
        }
        const visualHeight = height - bandHeight;
        const fit = `scale=w='max(2,trunc(min(${width},${visualHeight}*dar)/2)*2)':h='max(2,trunc(min(${visualHeight},${width}/dar)/2)*2)',setsar=1,pad=${width}:${height}:(ow-iw)/2:${bandHeight}+( ${visualHeight}-ih)/2:black`;
        await runMedia(tools.ffmpegPath, [...common, "-filter_complex_threads", "1",
          ...LOCAL_INPUT_OPTIONS, "-i", source.path, "-f", "ppm_pipe", "-i", card,
          "-filter_complex", `[0:${source.streamIndex}]trim=end_frame=1,setpts=PTS-STARTPTS,${fit}[base];[base][1:v]overlay=0:0:shortest=1,format=rgb24[card]`,
          "-map", "[card]", "-frames:v", "1", "-an", "-c:v", "png", "-threads", "1", "-f", "image2", still,
        ], signal);
      } else {
        await runMedia(tools.ffmpegPath, [...common, "-f", "ppm_pipe", "-i", card,
          "-frames:v", "1", "-an", "-c:v", "png", "-threads", "1", "-f", "image2", still,
        ], signal);
      }
      await runMedia(tools.ffmpegPath, [...common, "-f", "image2", "-pattern_type", "none",
        "-loop", "1", "-framerate", fps, "-i", still, "-frames:v", String(frameCount),
        "-an", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "0", "-pix_fmt", "yuv420p",
        "-r", fps, "-fps_mode", "cfr", "-enc_time_base:v", `${frameRate.den}/${frameRate.num}`,
        "-video_track_timescale", "240000", "-movie_timescale", "240000", "-f", "mp4", clip,
      ], signal);
      const probe = await probeMedia(clip, tools, signal);
      if (probe.video?.frameCount !== frameCount || probe.durationTick !== span.timelineEndTick - span.timelineStartTick) {
        throw new Error("分镜预演素材时长不符");
      }
      clipFiles.set(span.shotId, clip);
      clips.push({ id: span.shotId, assetId: span.shotId, sourceInTick: 0,
        sourceOutTick: span.timelineEndTick - span.timelineStartTick, timelineStartTick: span.timelineStartTick });
    }
    const plan = compileTimeline({ version: 1, frameRate, width, height, audioMode: "tracks",
      tracks: [{ id: "animatic", kind: "video", clips }] });
    result = await exportMp4(plan, (id) => {
      const path = clipFiles.get(id);
      if (!path) throw new Error("分镜预演素材缺失");
      return path;
    }, temporary, tools, signal);
    // Validate live references again immediately before candidate publication; the rendered bytes
    // are from verified private copies, never from subsequently edited external media.
    for (const source of snapshots.values()) await verifiedSource(source.reference, resolveAsset, signal);
  });
  if (!result) throw new Error("分镜预演未产生结果");
  const published: ExportResult = result;
  return { ...published, path: resolve(outputPath), basisDigest, shots, audio: "silent-planned-dialogue" };
}
