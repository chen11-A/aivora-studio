import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { canonicalJson } from "../core/json";
import { probeMedia, type MediaProbe, type MediaTools, type ResolveMedia } from "../media";
import { checkAbort, fingerprint, flushFile } from "../media/process";
import { isRetimed, TICKS_PER_SECOND, ticksPerFrame, validateAudioOwnership, type FrameRate, type RenderPlan, type RenderSpan } from "../timeline";

export interface OtioOptions {
  name: string;
  revision: number | string;
  purpose: "animatic" | "production";
  unsupportedFeatures?: readonly string[];
}
interface Inventory {
  assetId: string;
  path: string;
  sha256: string;
  byteLength: number;
  probe: MediaProbe;
}
interface Manifest {
  schema: "aivora-otio-handoff-v1";
  name: string;
  revision: number | string;
  purpose: "animatic" | "production";
  timelineSha256: string;
  limitations: readonly string[];
  plan: RenderPlan;
  media: Inventory[];
}
export interface OtioPackageResult {
  directory: string;
  timelinePath: string;
  manifestPath: string;
  mediaCount: number;
  revision: number | string;
  purpose: "animatic" | "production";
  limitations: readonly string[];
  receivingClient: "not-tested";
  baked?: boolean;
  bakedEffects?: readonly string[];
  formats?: readonly ("otio" | "fcpxml" | "premiere" | "jianying")[];
  files?: readonly string[];
}

const LIMITATIONS = [
  "仅转交原始素材与明确的简单剪切/独立音轨；接收端项目画布、输出帧率及音频混音需确认。",
  "不含字幕、特效、3D 指导或响度处理；本版本未验证实际剪辑客户端导入及重链。",
] as const;
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const digestPattern = /^[a-f0-9]{64}$/;
const pathPattern = /^media\/[a-f0-9]{64}\.[a-z0-9]{1,8}$/;
const visibleId = (id: unknown): id is string => typeof id === "string" && id.length > 0;
function rational(value: number, rate: number) {
  return { OTIO_SCHEMA: "RationalTime.1", rate, value };
}
function timeRange(start: number, duration: number, rate: number) {
  return { OTIO_SCHEMA: "TimeRange.1", start_time: rational(start, rate), duration: rational(duration, rate) };
}
function item(name: string, source_range: ReturnType<typeof timeRange> | null, metadata: object = {}) {
  return { name, source_range, metadata, effects: [], markers: [], enabled: true, color: null };
}
function gap(duration: number) {
  return { OTIO_SCHEMA: "Gap.1", ...item("", timeRange(0, duration, TICKS_PER_SECOND)) };
}
function clip(span: RenderSpan, source: Inventory, sourceRange: ReturnType<typeof timeRange>, availableRange: ReturnType<typeof timeRange>, role: "video" | "audio") {
  const extended = span as RenderSpan & { role?: string; gain?: number; shotId?: string; nativeAudio?: { participation: string; gain: number } };
  return {
    OTIO_SCHEMA: "Clip.2", ...item(span.clipId, sourceRange, { aivora: {
      assetId: span.assetId, trackId: span.trackId, clipId: span.clipId, timelineStartTick: span.timelineStartTick,
      timelineEndTick: span.timelineEndTick, sourceInTick: span.sourceInTick, sourceOutTick: span.sourceOutTick, role,
      ...(extended.role ? { audioRole: extended.role } : {}), ...(extended.shotId ? { shotId: extended.shotId } : {}),
      ...(extended.nativeAudio ? { originalAudio: extended.nativeAudio } : {}),
    } }),
    media_references: { DEFAULT_MEDIA: {
      OTIO_SCHEMA: "ExternalReference.1", metadata: {}, name: basename(source.path),
      available_range: availableRange, available_image_bounds: null, target_url: source.path,
    } },
    active_media_reference_key: "DEFAULT_MEDIA",
  };
}
type Child = ReturnType<typeof gap> | ReturnType<typeof clip>;
function track(name: string, kind: "Video" | "Audio", children: Child[]) {
  return { OTIO_SCHEMA: "Track.1", ...item(name, null), children, kind };
}
function baseCheck(plan: RenderPlan): void {
  if(plan.audioSpans.some(span=>(span.pan??0)!==0))throw new Error("OTIO 本轮不支持左右声道平衡，不能静默恢复居中。");
  if(plan.dialogueDucking)throw new Error("OTIO 本轮不支持对白优先包络，不能静默丢失混音效果。");
  if(plan.transitions.length)throw new Error("OTIO 本轮不支持叠化交接，不能静默降级为硬切。");
  if(plan.videoSpans.some(span=>span.lockedSource))throw new Error("保声换画请使用多格式预烘焙，不能改用新画面原声。");
  if(plan.videoSpans.some(span=>isRetimed(span.retime)))throw new Error("OTIO 本轮不支持变速或定格交接，不能静默恢复为原速。");
  // The desktop's explicit mute/replace workflow is mixed even when no
  // picture participates in audio. Preserve that exact plan, never convert it.
  if (plan.audioMode === "mixed") {
    if (plan.videoSpans.some(span => span.nativeAudio)) throw new Error("OTIO 不支持有参与原声的混音交接；不会自动静音画面。");
    validateAudioOwnership(plan);
  }
  if (plan.version !== 1 || plan.ticksPerSecond !== TICKS_PER_SECOND ||
      (plan.audioMode !== "native" && plan.audioMode !== "tracks" && plan.audioMode !== "mixed") || !Number.isSafeInteger(plan.totalTicks) ||
      plan.totalTicks <= 0 || plan.totalFrames * ticksPerFrame(plan.frameRate) !== plan.totalTicks ||
      !Number.isSafeInteger(plan.width) || !Number.isSafeInteger(plan.height) || plan.width < 1 || plan.height < 1 ||
      plan.videoSpans.length < 1 || (plan.audioMode === "native" && plan.audioSpans.length > 0)) {
    throw new Error("OTIO 本轮仅支持单画面连续硬切、非混合原声或独立音轨");
  }
}
function checkSpan(span: RenderSpan): void {
  const extended = span as RenderSpan & { gain?: number; nativeAudio?: { gain?: number } };
  if (![span.sourceInTick, span.sourceOutTick, span.timelineStartTick, span.timelineEndTick].every(v => Number.isSafeInteger(v) && v >= 0) ||
      span.sourceInTick >= span.sourceOutTick || span.timelineStartTick >= span.timelineEndTick ||
      span.sourceOutTick - span.sourceInTick !== span.timelineEndTick - span.timelineStartTick ||
      ![span.clipId, span.assetId, span.trackId].every(visibleId) ||
      (extended.gain !== undefined && extended.gain !== 1) ||
      (extended.nativeAudio?.gain !== undefined && extended.nativeAudio.gain !== 1)) {
    throw new Error("OTIO 当前不支持静音、增益、速度或非等长源区间");
  }
}
function frames(tick: number, rate: FrameRate): number {
  const size = ticksPerFrame(rate);
  if (tick % size !== 0) throw new Error("OTIO 未支持源视频非帧对齐裁切");
  return tick / size;
}

function buildTimeline(plan: RenderPlan, inventory: Inventory[], options: Pick<OtioOptions, "name" | "revision" | "purpose">) {
  baseCheck(plan);
  const sourceById = new Map(inventory.map(i => [i.assetId, i]));
  if (sourceById.size !== inventory.length) throw new Error("交付素材 ID 重复");
  const videoChildren: Child[] = [];
  const nativeChildren: Child[] = [];
  const trackNames = new Map<string, Child[]>();
  const positions = new Map<string, number>();
  const placements = new Set<string>();
  const used = new Set<string>();
  const addPlacement = (span: RenderSpan): Inventory => {
    checkSpan(span);
    if (placements.has(span.clipId)) throw new Error("重复片段 ID");
    placements.add(span.clipId);
    used.add(span.assetId);
    const source = sourceById.get(span.assetId);
    if (!source) throw new Error("片段没有可验证的素材引用");
    return source;
  };
  let end = 0;
  const videoTrackId = plan.videoSpans[0]!.trackId;
  for (const span of plan.videoSpans) {
    const source = addPlacement(span);
    const video = source.probe.video;
    const native = (span as RenderSpan & { nativeAudio?: { participation: string } }).nativeAudio;
    if (native && (plan.audioMode !== "native" || native.participation !== "native-mix")) throw new Error("OTIO 不支持当前画面原声混音归属");
    if (plan.audioMode === "mixed" && source.probe.audio) throw new Error("OTIO 该独立音轨组合要求画面素材实际无音轨；不自动丢弃或转换原声。");
    if (!video || source.probe.kind !== "video" || video.startTick !== 0 ||
        span.sourceOutTick > source.probe.durationTick || span.timelineStartTick !== end || span.trackId !== videoTrackId ||
        span.outputStartFrame !== frames(span.timelineStartTick, plan.frameRate) ||
        span.outputFrames !== frames(span.timelineEndTick - span.timelineStartTick, plan.frameRate)) {
      throw new Error("OTIO 需要可验证的零起点 CFR 视频与连续画面区间");
    }
    if (video.width * plan.height !== video.height * plan.width) {
      throw new Error("OTIO 不会静默丢失不同宽高比画面中的适配/留边效果");
    }
    const sourceRate = video.frameRate.num / video.frameRate.den;
    videoChildren.push(clip(span, source, timeRange(frames(span.sourceInTick, video.frameRate),
      frames(span.sourceOutTick - span.sourceInTick, video.frameRate), sourceRate),
      timeRange(0, video.frameCount, sourceRate), "video"));
    if (plan.audioMode === "native") {
      const audio = source.probe.audio;
      if (!audio) nativeChildren.push(gap(span.timelineEndTick - span.timelineStartTick));
      else {
        if (audio.startTick !== 0 || span.sourceOutTick > audio.durationTick) {
          throw new Error("OTIO 未支持原生音轨起点偏移或不足覆盖的视频片段");
        }
        nativeChildren.push(clip(span, source, timeRange(span.sourceInTick, span.sourceOutTick - span.sourceInTick, TICKS_PER_SECOND),
          timeRange(0, audio.durationTick, TICKS_PER_SECOND), "audio"));
      }
    }
    end = span.timelineEndTick;
  }
  if (end !== plan.totalTicks) throw new Error("OTIO 视频时长与渲染快照不符");
  for (const span of plan.audioSpans) {
    const source = addPlacement(span);
    const audio = source.probe.audio;
    if (source.probe.kind !== "audio" || !audio || audio.startTick !== 0 ||
        span.sourceOutTick > audio.durationTick || span.timelineEndTick > plan.totalTicks) {
      throw new Error("OTIO 独立音轨仅支持零起点、完整覆盖的独立音频素材");
    }
    if (span.trackId === videoTrackId) throw new Error("音轨 ID 与视频轨冲突");
    const children = trackNames.get(span.trackId) ?? [];
    const prev = positions.get(span.trackId) ?? 0;
    if (span.timelineStartTick < prev) throw new Error("OTIO 音轨片段重叠或未排序");
    if (span.timelineStartTick > prev) children.push(gap(span.timelineStartTick - prev));
    children.push(clip(span, source, timeRange(span.sourceInTick, span.sourceOutTick - span.sourceInTick, TICKS_PER_SECOND),
      timeRange(0, audio.durationTick, TICKS_PER_SECOND), "audio"));
    trackNames.set(span.trackId, children);
    positions.set(span.trackId, span.timelineEndTick);
  }
  if (used.size !== inventory.length) throw new Error("交付清单包含未引用素材");
  const tracks = [track(videoTrackId, "Video", videoChildren)];
  if (nativeChildren.some(child => child.OTIO_SCHEMA === "Clip.2")) tracks.push(track("Native source audio", "Audio", nativeChildren));
  for (const [name, children] of trackNames) {
    const remain = plan.totalTicks - positions.get(name)!;
    if (remain) children.push(gap(remain));
    tracks.push(track(name, "Audio", children));
  }
  return {
    OTIO_SCHEMA: "Timeline.1", name: options.name, global_start_time: rational(0, plan.frameRate.num / plan.frameRate.den),
    metadata: { aivora: { revision: options.revision, purpose: options.purpose, totalTicks: plan.totalTicks,
      frameRate: plan.frameRate, width: plan.width, height: plan.height, receivingClient: "not-tested" } },
    tracks: { OTIO_SCHEMA: "Stack.1", ...item("tracks", null), children: tracks },
  };
}

function result(directory: string, manifest: Manifest): OtioPackageResult {
  return { directory, timelinePath: join(directory, "timeline.otio"), manifestPath: join(directory, "manifest.json"),
    mediaCount: new Set(manifest.media.map(m => m.path)).size, revision: manifest.revision, purpose: manifest.purpose,
    limitations: manifest.limitations, receivingClient: "not-tested" };
}
async function ownedFile(root: string, rel: string): Promise<string> {
  if (rel !== "timeline.otio" && rel !== "manifest.json" && !pathPattern.test(rel)) throw new Error("交付引用路径非法");
  const path = resolve(root, rel);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || await realpath(path) !== path) throw new Error("交付引用不是包内普通文件");
  return path;
}

/** Reopen a package on a different root and verify its canonical plan mapping
 * and every media byte. Does not load arbitrary URLs or claim NLE compatibility. */
export async function verifyOtioPackage(directory: string, signal?: AbortSignal): Promise<OtioPackageResult> {
  checkAbort(signal);
  const root = await realpath(directory);
  const manifestPath = await ownedFile(root, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
  if (manifest.schema !== "aivora-otio-handoff-v1" || !visibleId(manifest.name) ||
      (typeof manifest.revision !== "number" && typeof manifest.revision !== "string") ||
      (manifest.purpose !== "animatic" && manifest.purpose !== "production") ||
      !digestPattern.test(manifest.timelineSha256) || !Array.isArray(manifest.media) ||
      canonicalJson(manifest.limitations) !== canonicalJson(LIMITATIONS)) throw new Error("交付清单格式无效");
  const timelinePath = await ownedFile(root, "timeline.otio");
  const timeline = await readFile(timelinePath, "utf8");
  if (hash(timeline) !== manifest.timelineSha256 ||
      canonicalJson(JSON.parse(timeline)) !== canonicalJson(buildTimeline(manifest.plan, manifest.media, manifest))) {
    throw new Error("OTIO 内容与交付清单、源区间或轨道映射不一致");
  }
  const verified = new Set<string>();
  for (const entry of manifest.media) {
    if (!visibleId(entry.assetId) || !digestPattern.test(entry.sha256) || !pathPattern.test(entry.path) ||
        !entry.path.startsWith("media/" + entry.sha256 + ".") || !Number.isSafeInteger(entry.byteLength) || entry.byteLength <= 0) {
      throw new Error("交付媒体清单无效");
    }
    if (verified.has(entry.path + ":" + entry.byteLength)) continue;
    const actual = await fingerprint(await ownedFile(root, entry.path), signal);
    if (actual.sha256 !== entry.sha256 || actual.byteLength !== entry.byteLength) throw new Error("交付媒体内容摘要不匹配");
    verified.add(entry.path + ":" + entry.byteLength);
  }
  return result(root, manifest);
}

/** Write a new directory only. Manifest is written last and serves as the
 * publication marker; failure cleans only files created by this operation.
 */
export async function exportOtioPackage(
  plan: RenderPlan, resolveMedia: ResolveMedia, outputDirectory: string, tools: MediaTools,
  options: OtioOptions, signal?: AbortSignal,
): Promise<OtioPackageResult> {
  plan = structuredClone(plan);
  options = structuredClone(options);
  checkAbort(signal);
  baseCheck(plan);
  if (options.unsupportedFeatures?.length) throw new Error("OTIO 不支持当前剪辑功能：" + options.unsupportedFeatures.join("、"));
  if (!visibleId(options.name) || (options.purpose !== "animatic" && options.purpose !== "production") ||
      (typeof options.revision !== "number" && typeof options.revision !== "string")) throw new Error("交付用途或工程修订无效");
  const root = join(await realpath(dirname(resolve(outputDirectory))), basename(resolve(outputDirectory)));
  const inventory: Inventory[] = [];
  const sourcePaths = new Map<string, string>();
  for (const assetId of new Set([...plan.videoSpans, ...plan.audioSpans].map(s => s.assetId))) {
    const source = await realpath(await resolveMedia(assetId));
    const identity = await fingerprint(source, signal);
    const extension = extname(source).slice(1).toLowerCase();
    if (!/^[a-z0-9]{1,8}$/.test(extension)) throw new Error("素材缺少可携带的文件扩展名");
    const probe = await probeMedia(source, tools, signal);
    inventory.push({ assetId, ...identity, path: `media/${identity.sha256}.${extension}`, probe });
    sourcePaths.set(assetId, source);
  }
  const timeline = JSON.stringify(buildTimeline(plan, inventory, options), null, 2) + "\n";
  const manifest: Manifest = { schema: "aivora-otio-handoff-v1", name: options.name, revision: options.revision,
    purpose: options.purpose, timelineSha256: hash(timeline), limitations: LIMITATIONS, plan, media: inventory };
  // Exclusive creation means no existing output directory or user's contents can be overwritten.
  await mkdir(root);
  const created: string[] = [];
  let mediaDirCreated = false;
  try {
    await mkdir(join(root, "media"));
    mediaDirCreated = true;
    const copied = new Set<string>();
    for (const entry of inventory) {
      checkAbort(signal);
      const source = sourcePaths.get(entry.assetId)!;
      if (!copied.has(entry.path)) {
        const output = join(root, entry.path);
        await copyFile(source, output, constants.COPYFILE_EXCL);
        created.push(output);
        await flushFile(output);
        copied.add(entry.path);
      }
      const current = await fingerprint(source, signal);
      if (current.sha256 !== entry.sha256 || current.byteLength !== entry.byteLength) throw new Error("交付期间原素材变化");
      const staged = await fingerprint(join(root, entry.path), signal);
      if (staged.sha256 !== entry.sha256 || staged.byteLength !== entry.byteLength) throw new Error("交付媒体复制校验失败");
    }
    for (const [filename, body] of [["timeline.otio", timeline], ["manifest.json", JSON.stringify(manifest, null, 2) + "\n"]]) {
      checkAbort(signal);
      const path = join(root, filename!);
      await writeFile(path, body!, { flag: "wx" });
      created.push(path);
      await flushFile(path);
    }
    return await verifyOtioPackage(root, signal);
  } catch (error) {
    for (const path of created.reverse()) await rm(path, { force: true }).catch(() => undefined);
    if (mediaDirCreated) await rmdir(join(root, "media")).catch(() => undefined);
    await rmdir(root).catch(() => undefined);
    throw error;
  }
}

export {
  exportMultiNleHandoffPackage,
  verifyMultiNleHandoffPackage,
  type MultiNleHandoffOptions,
  type MultiNleHandoffResult,
  type NleHandoffFormat,
} from "./nle-handoff";

