import { createHash } from "node:crypto";
import { canonicalJson } from "../core/json";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, lstat, writeFile, link, rm, unlink, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { sampleStageFrame, validateSceneStage, validateStageBinding, type StageFrameSample, type StageState } from "../stage";
import { frameToTick, requireTick, type FrameRate, type RenderPlan } from "../timeline";
import { probeMedia, type MediaTools } from "../media";
import { checkAbort, fingerprint, flushFile, runMedia, LOCAL_INPUT_OPTIONS } from "../media/process";
import { projectStageRgb } from "./projection";

export interface StageGuideRange { startFrame: number; endFrame: number }
export interface StageGuideOptions { width: number; height: number; revision: string; tailHoldFrames?: number; basisVersion?: 2 }
export interface StageGuideFrame {
  frame: number; timelineTick: number; sourceTick: number; performanceTick: number;
  sceneId: string; shotId: string; clipId: string; assetId: string; cameraId: string;
  ptsTick: number; sampleSha256: string; rgbSha256: string; decodedSha256: string;
  /** Generation-only repeated sample; frame/timelineTick still identify the original edit frame. */
  tailHold?: true;
}
export interface StageGuideManifest {
  version: 1; kind: "stage-wireframe"; revision: string; basisSha256: string; basisVersion?: 2;
  range: StageGuideRange; frameRate: FrameRate; width: number; height: number; frameCount: number; durationTick: number;
  frames: StageGuideFrame[];
  files: { first: GuideFile; last: GuideFile; control: GuideFile };
  /** Always local reference only; downstream provider compatibility has not been verified. */
  providerVerified: false;
}
interface GuideFile { name: string; sha256: string; byteLength: number }

function hash(data: string | Buffer): string { return createHash("sha256").update(data).digest("hex"); }
function assertInput(state: StageState, plan: RenderPlan, range: StageGuideRange, options: StageGuideOptions): void {
  requireTick(range.startFrame, "指导片起始帧"); requireTick(range.endFrame, "指导片结束帧");
  if (range.endFrame <= range.startFrame || range.endFrame > plan.totalFrames) throw new Error("指导片范围无效");
  if (!options.revision.trim()) throw new Error("指导片需要已知修订依据");
  for (const size of [options.width, options.height]) {
    if (!Number.isSafeInteger(size) || size < 2 || size % 2 || size > 2048) throw new RangeError("指导片尺寸必须为偶数且 2..2048 像素");
  }
  if (options.width * plan.height !== options.height * plan.width) throw new Error("指导片画幅必须与当前时间线相同");
  const hold=options.tailHoldFrames??0;
  if(!Number.isSafeInteger(hold)||hold<0||hold>3)throw new Error("生成尾帧保持仅限 0–3 帧");
  if ((range.endFrame - range.startFrame + hold) > 10_000) throw new RangeError("指导片范围过长，请按镜头选择，避免无界处理");
  const worlds = new Map(state.worlds.map((world) => [world.sceneId, world]));
  if (worlds.size !== state.worlds.length) throw new Error("重复舞台场次");
  for (const world of worlds.values()) validateSceneStage(world);
  const bound = new Set<string>();
  for (const binding of state.bindings) {
    const world = worlds.get(binding.sceneId);
    if (!world || bound.has(binding.clipId)) throw new Error("舞台关联不存在或重复");
    bound.add(binding.clipId); validateStageBinding(binding, world);
  }
}
export function stageGuideBasis(state: StageState, plan: RenderPlan, range: StageGuideRange, options: StageGuideOptions): string {
  const {startFrame,endFrame}=range, {width,height,revision,tailHoldFrames,basisVersion}=options;
  const bounds={startFrame,endFrame}, settings={width,height,revision,...(tailHoldFrames?{tailHoldFrames}:{})};
  // Legacy persisted receipts must still match their original full-plan hash. Never silently re-sign.
  if(basisVersion===undefined)return hash(JSON.stringify([state,plan,bounds,settings]));
  if(basisVersion!==2)throw Error("不支持的舞台指导依据版本");
  // Stage sampling reads picture mapping, frame clock, stage geometry and camera, never audio.
  // Keep every picture occurrence and transition, including handles; remove only audio-derived fields.
  const picture={version:plan.version,ticksPerSecond:plan.ticksPerSecond,frameRate:plan.frameRate,
    width:plan.width,height:plan.height,totalTicks:plan.totalTicks,totalFrames:plan.totalFrames,
    videoSpans:plan.videoSpans.map(({nativeAudio,...span})=>{void nativeAudio;return span;}),transitions:plan.transitions};
  return hash(canonicalJson([basisVersion,state,picture,bounds,settings]));
}
function frameRecord(sample: StageFrameSample, rgb: Buffer, startFrame: number, rate: FrameRate): Omit<StageGuideFrame, "decodedSha256"> {
  return { frame: sample.frame, timelineTick: sample.timelineTick, sourceTick: sample.sourceTick,
    performanceTick: sample.performanceTick, sceneId: sample.sceneId, shotId: sample.shotId,
    clipId: sample.clipId, assetId: sample.assetId, cameraId: sample.camera.id,
    ptsTick: frameToTick(sample.frame - startFrame, rate), sampleSha256: hash(JSON.stringify(sample)), rgbSha256: hash(rgb) };
}

async function encode(
  output: string, state: StageState, plan: RenderPlan, range: StageGuideRange, options: StageGuideOptions,
  tools: MediaTools, evidence: Omit<StageGuideFrame, "decodedSha256">[], signal?: AbortSignal,
): Promise<void> {
  checkAbort(signal);
  const child = spawn(tools.ffmpegPath, ["-v", "error", "-nostdin", "-n", "-filter_threads", "1", "-f", "rawvideo", "-pixel_format", "rgb24",
    "-video_size", `${options.width}x${options.height}`, "-framerate", `${plan.frameRate.num}/${plan.frameRate.den}`,
    "-i", "pipe:0", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "14",
    "-threads", "1", "-movflags", "+faststart", output], { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8"); child.stderr.on("data", (data: string) => { stderr = (stderr + data).slice(-16_384); });
  const cancel = () => { child.kill("SIGKILL"); };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  const done = new Promise<void>((ok, fail) => {
    child.once("error", fail);
    child.once("close", (code) => code === 0 ? ok() : fail(new Error(`指导片编码失败：${stderr}`)));
  });
  function* frames() {
    let last:Buffer|undefined;
    for (let frame = range.startFrame; frame < range.endFrame; frame++) {
      checkAbort(signal);
      const sample = sampleStageFrame(state, plan, frame);
      if (!sample) throw new Error(`第 ${frame} 帧无有效舞台关联，不能伪造指导画面`);
      const rgb = projectStageRgb(sample, options.width, options.height);
      evidence.push(frameRecord(sample, rgb, range.startFrame, plan.frameRate));
      last=rgb; yield rgb;
    }
    const record=evidence.at(-1);
    if(last&&record)for(let i=0;i<(options.tailHoldFrames??0);i++){
      checkAbort(signal);
      evidence.push({...record,ptsTick:frameToTick(range.endFrame-range.startFrame+i,plan.frameRate),tailHold:true});
      yield last;
    }
  }
  try {
    await Promise.all([pipeline(Readable.from(frames()), child.stdin), done]);
    checkAbort(signal);
  } catch (error) {
    cancel();
    await done.catch(() => undefined);
    checkAbort(signal); throw error;
  } finally { signal?.removeEventListener("abort", cancel); }
}

async function decodeEvidence(path: string, tools: MediaTools, frames: Omit<StageGuideFrame, "decodedSha256">[],
  rate: FrameRate, signal?: AbortSignal): Promise<StageGuideFrame[]> {
  let timebase: [bigint, bigint] | undefined;
  const decoded: StageGuideFrame[] = [];
  await runMedia(tools.ffmpegPath, ["-v", "error", ...LOCAL_INPUT_OPTIONS, "-i", path, "-map", "0:v:0",
    "-an", "-pix_fmt", "yuv420p", "-f", "framehash", "-hash", "sha256", "-"], signal, (line) => {
      const tb = /^#tb 0:\s*(\d+)\/(\d+)/u.exec(line);
      if (tb) timebase = [BigInt(tb[1]!), BigInt(tb[2]!)];
      if (line.startsWith("#") || !line.trim()) return;
      const fields = line.split(",").map((item) => item.trim());
      const frame = frames[decoded.length];
      if (!timebase || !frame || fields.length !== 6 || !/^[0-9a-f]{64}$/u.test(fields[5]!)) throw new Error("指导片解码证据不完整");
      const [num, den] = timebase;
      const pts = BigInt(fields[2]!);
      const duration = BigInt(fields[3]!);
      if (pts * num * BigInt(rate.num) !== BigInt(decoded.length) * den * BigInt(rate.den) ||
          duration * num * BigInt(rate.num) !== den * BigInt(rate.den)) throw new Error("指导片解码帧 PTS/时长不符合主时间轴");
      decoded.push({ ...frame, decodedSha256: fields[5]! });
    });
  if (decoded.length !== frames.length) throw new Error("指导片实际解码帧数不匹配");
  return decoded;
}

/** Publishes a new manifest-backed local directory only after render + decode verify.
 * The returned manifest remains a candidate; caller must compare current basis before adoption.
 */
export async function exportStageGuide(
  inputState: StageState, inputPlan: RenderPlan, inputRange: StageGuideRange, outputDirectory: string,
  tools: MediaTools, inputOptions: StageGuideOptions, signal?: AbortSignal,
): Promise<StageGuideManifest> {
  checkAbort(signal);
  const state = structuredClone(inputState), plan = structuredClone(inputPlan), range = { ...inputRange }, options = { ...inputOptions };
  assertInput(state, plan, range, options);
  const basisSha256 = stageGuideBasis(state, plan, range, options);
  const output = resolve(outputDirectory);
  try { await lstat(output); throw new Error("指导片目录已存在，请选择新目录"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const temporary = await mkdtemp(join(dirname(output), ".aivora-stage-guide-"));
  const published: string[] = [];
  let created = false;
  try {
    const evidence: Omit<StageGuideFrame, "decodedSha256">[] = [];
    const control = join(temporary, "control.mp4");
    await encode(control, state, plan, range, options, tools, evidence, signal);
    const frameCount = range.endFrame - range.startFrame + (options.tailHoldFrames??0);
    const probe = await probeMedia(control, tools, signal);
    if (!probe.video || probe.audio || probe.video.frameCount !== frameCount || probe.video.startTick !== 0 || probe.video.width !== options.width ||
      probe.video.height !== options.height || probe.video.frameRate.num * plan.frameRate.den !== plan.frameRate.num * probe.video.frameRate.den ||
      probe.durationTick !== frameToTick(frameCount, plan.frameRate)) throw new Error("指导片实际媒体规格与计划不匹配");
    const frames = await decodeEvidence(control, tools, evidence, plan.frameRate, signal);
    for (const [name, index] of [["first.png", 0], ["last.png", frameCount - 1]] as const) {
      await runMedia(tools.ffmpegPath, ["-v", "error", "-n", ...LOCAL_INPUT_OPTIONS, "-i", control, "-vf",
        `select=eq(n\\,${index})`, "-frames:v", "1", "-threads", "1", join(temporary, name)], signal);
      const still = await probeMedia(join(temporary, name), tools, signal);
      if (!still.image || still.image.width !== options.width || still.image.height !== options.height) throw new Error("指导片首尾帧不匹配");
    }
    const file = async (name: string): Promise<GuideFile> => ({ name, ...await fingerprint(join(temporary, name), signal) });
    const manifest: StageGuideManifest = { version: 1, kind: "stage-wireframe", revision: options.revision, basisSha256, ...(options.basisVersion?{basisVersion:options.basisVersion}:{}), range,
      frameRate: plan.frameRate, width: options.width, height: options.height, frameCount, durationTick: frameToTick(frameCount, plan.frameRate),
      frames, files: { first: await file("first.png"), last: await file("last.png"), control: await file("control.mp4") }, providerVerified: false };
    await writeFile(join(temporary, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
    const names = ["first.png", "last.png", "control.mp4", "manifest.json"];
    for (const name of names) await flushFile(join(temporary, name));
    checkAbort(signal);
    await mkdir(output);
    created = true;
    // Completion marker is last, no-clobber links; do not remove anyone else's concurrent files.
    for (const name of names) { checkAbort(signal); await link(join(temporary, name), join(output, name)); published.push(name); }
    return manifest;
  } catch (error) {
    if (created) {
      for (const name of published.reverse()) await unlink(join(output, name)).catch(() => undefined);
      await rmdir(output).catch(() => undefined);
    }
    throw error;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
export { projectStageRgb } from "./projection";
