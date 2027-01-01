import { constants } from "node:fs";
import { copyFile, lstat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  checkAbort, filterGraphFileArgs, fingerprint, frameTicks, LOCAL_INPUT_OPTIONS,
  MEDIA_TICKS_PER_SECOND as TPS, publishNew, runMedia, sampleCeil,
} from "./process";
import { probeMedia } from "./probe";
import type { ExportResult, MediaProbe, MediaTools } from "./types";
import { compileDirectorCut, type DirectorCutInput, type DirectorCutMapping, type DirectorPictureSpan } from "./director-cut-plan";

export * from "./director-cut-plan";

export interface DirectorCutRequest extends DirectorCutInput {
  tools: MediaTools;
  outputPath: string;
  signal?: AbortSignal;
}

export type DirectorCutResult = ExportResult & { mapping: DirectorCutMapping };

/** Caller resolves authorized local project assets and supplies an unused private
 * candidate path. Model text is never interpreted as filter syntax or filenames. */
async function identity(path: string) {
  if (!isAbsolute(path)) throw Error("精剪仅允许工程内已解析的本地文件。");
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || info.size === 0n) throw Error("精剪原片缺失或不是普通文件。");
  return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(":");
}

async function requireSquarePixels(path: string, probe: MediaProbe, tools: MediaTools, signal?: AbortSignal) {
  const index = probe.video?.streamIndex;
  if (index === undefined) throw Error("精剪需要可解码视频。");
  const result = JSON.parse(await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-select_streams", String(index),
    "-show_entries", "stream=sample_aspect_ratio:stream_tags=rotate:stream_side_data=rotation", "-of", "json", path,
  ], signal)) as { streams?: { sample_aspect_ratio?: string; tags?: { rotate?: string }; side_data_list?: { rotation?: number }[] }[] };
  const stream = result.streams?.[0];
  if (!stream || (stream.sample_aspect_ratio && !["1:1", "N/A", "0:1"].includes(stream.sample_aspect_ratio)) ||
      Number(stream.tags?.rotate ?? 0) !== 0 || stream.side_data_list?.some(s => (s.rotation ?? 0) !== 0))
    throw Error("原片旋转或像素比例未归一，无法核实裁切坐标。");
}

function cropFilter(span: DirectorPictureSpan) {
  const box = span.crop;
  if (!box) return "";
  const last = Math.max(1, span.end - span.start - 1);
  const y = box.endY === undefined ? String(box.y) :
    `floor(${box.y}+(${box.endY}-${box.y})*n/${last}+0.5)`;
  // Crop before sampling the project clock. This keeps the camera position
  // identical across all displayed copies of a source frame, including odd Y.
  return `,format=yuv444p,crop=w=${box.width}:h=${box.height}:x=${box.x}:y='${y}':exact=1`;
}

function renderGraph(m: DirectorCutMapping, probes: readonly MediaProbe[], paths: string[]) {
  const args = ["-hide_banner", "-nostdin", "-nostats", "-v", "error", "-xerror", "-n", "-filter_complex_threads", "1"];
  const filters: string[] = [];
  const step = frameTicks(m.frameRate);
  const fps = `${m.frameRate.num}/${m.frameRate.den}`;
  // Independent input cursors also support non-monotone sound windows without
  // retaining entire decoded originals in a split/concat filter queue.
  let next = 0;
  function input(source: number, stream: number) {
    args.push(...LOCAL_INPUT_OPTIONS, "-threads", "1", "-noautorotate", "-i", paths[source]!);
    return `[${next++}:${stream}]`;
  }
  const picture = m.video.map((span, i) => {
    const v = probes[span.source]!.video!;
    const phase = span.outputStartFrame * step - span.outputStartTick;
    const frames = span.outputEndFrame - span.outputStartFrame;
    const out = `[v${i}]`;
    // Match video-render.ts: nearest prior source PTS, a look-ahead sentinel
    // outside the verified interval and no extra output frame at a cut.
    filters.push(input(span.source, v.streamIndex) +
      `trim=start_frame=${span.start}:end_frame=${span.end},setpts=PTS-STARTPTS${cropFilter(span)}` +
      `,tpad=stop_mode=clone:stop=1,settb=1/${TPS},setpts=N*${frameTicks(v.frameRate)}-${phase}` +
      `,fps=${fps}:round=up:start_time=0,trim=end_frame=${frames},setpts=PTS-STARTPTS` +
      `,scale=${m.width}:${m.height}:flags=lanczos,setsar=1,format=yuv420p` + out);
    return out;
  });
  const sound = m.audio.map((span, i) => {
    const audio = probes[span.source]!.audio!;
    const out = `[a${i}]`;
    filters.push(input(span.source, audio.streamIndex) +
      "asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo," +
      `atrim=start_sample=${span.sourceStartSample}:end_sample=${span.sourceEndSample},asetpts=N/SR/TB` + out);
    return out;
  });
  filters.push(picture.join("") + `concat=n=${picture.length}:v=1:a=0,settb=1/${TPS},setpts=N*${step}[picture]`);
  filters.push(sound.join("") + `concat=n=${sound.length}:v=0:a=1,asetpts=N/SR/TB[sound]`);
  return { args, graph: filters.join(";"), fps };
}

/** Creates a local, unadopted candidate. The host must recheck project, revision,
 * take approval and visibility before importing; the renderer cannot approve reuse. */
export async function renderDirectorCut(request: DirectorCutRequest): Promise<DirectorCutResult> {
  const { signal, ...rest } = request;
  checkAbort(signal);
  const input = structuredClone(rest);
  const { sources, outputPath, tools } = input;
  if (!Array.isArray(sources) || !sources.length || sources.length > 2 ||
      !isAbsolute(outputPath) || !/\.mp4$/i.test(outputPath)) throw Error("精剪需要本地来源和新的 MP4 输出路径。");
  let result: DirectorCutResult | undefined;
  await publishNew(outputPath, ".mp4", signal, async temporary => {
    const folder = dirname(temporary);
    const ids: string[] = [], paths: string[] = [], probes: MediaProbe[] = [];
    for (const [i, source] of sources.entries()) {
      checkAbort(signal);
      ids.push(await identity(source.path));
      // The private byte snapshot pins the media used for both decoding and
      // rendering even if the original is briefly exchanged and restored.
      const path = join(folder, "source-" + i + ".media");
      await copyFile(source.path, path, constants.COPYFILE_EXCL);
      if ((await fingerprint(path, signal)).sha256 !== source.sha256 || await identity(source.path) !== ids[i])
        throw Error("精剪原片已更换或摘要不匹配。");
      const probe = await probeMedia(path, tools, signal, { requireUniformVideoDimensions: true });
      await requireSquarePixels(path, probe, tools, signal);
      paths.push(path);
      probes.push(probe);
    }
    const mapping = compileDirectorCut(input, probes);
    const { args, graph, fps } = renderGraph(mapping, probes, paths);
    if (graph.length + args.join(" ").length > 20000) {
      const script = join(folder, "director.ffgraph");
      await writeFile(script, graph, { flag: "wx" });
      args.push(...await filterGraphFileArgs(tools.ffmpegPath, script, signal));
    } else args.push("-filter_complex", graph);
    await runMedia(tools.ffmpegPath, [...args,
      "-map", "[picture]", "-map", "[sound]", "-r", fps, "-fps_mode", "cfr",
      "-enc_time_base:v", `${mapping.frameRate.den}/${mapping.frameRate.num}`,
      "-video_track_timescale", String(TPS), "-movie_timescale", String(TPS),
      "-c:v", "libx264", "-preset", "fast", "-crf", "16", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k",
      "-movflags", "+faststart", "-f", "mp4", temporary,
    ], signal);
    const probe = await probeMedia(temporary, tools, signal, { requireUniformVideoDimensions: true });
    const { video: v, audio: a } = probe;
    if (!v || v.width !== mapping.width || v.height !== mapping.height || v.startTick !== 0 ||
        frameTicks(v.frameRate) !== frameTicks(mapping.frameRate) || v.frameCount !== mapping.targetFrames ||
        probe.durationTick !== mapping.durationTick || !a || a.startTick !== 0 || a.channels !== 2 ||
        a.sampleRate !== 48000 || a.durationTick !== sampleCeil(mapping.durationTick) * 5)
      throw Error("精剪候选帧格或声音时长不符，未发布。");
    for (const [i, source] of sources.entries()) {
      if ((await fingerprint(source.path, signal)).sha256 !== source.sha256 || await identity(source.path) !== ids[i])
        throw Error("渲染期间原片已更换，未发布。");
    }
    result = { path: resolve(outputPath), ...await fingerprint(temporary, signal), probe, mapping };
  });
  if (!result) throw Error("精剪未生成候选。");
  return result;
}
