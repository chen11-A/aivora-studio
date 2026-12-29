import { frameToTick, ticksPerFrame, type RenderPlan } from "../timeline";

export interface OverlayKeyframe {
  frameOffset: number;
  x: number;
  y: number;
  opacity: number;
}
export interface OverlayClip {
  id: string;
  assetId: string;
  sha256: string;
  kind: "still" | "video";
  sourceInTick: number;
  sourceOutTick: number;
  timelineStartTick: number;
  timelineEndTick: number;
  width: number;
  height: number;
  keyframes: OverlayKeyframe[];
}
export interface OverlayDocument {
  version: 1;
  clips: OverlayClip[];
}
export interface PixelKeyframe {
  frameOffset: number;
  /** Half-pixel-plane units (2 output pixels), avoiding chroma misalignment. */
  x2: number;
  y2: number;
  alpha: number;
}
export interface OverlayRenderClip {
  id: string;
  assetId: string;
  sha256: string;
  kind: "still" | "video";
  sourceInTick: number;
  sourceOutTick: number;
  startFrame: number;
  endFrame: number;
  width: number;
  height: number;
  keyframes: PixelKeyframe[];
}
export interface OverlayPlan {
  version: 1;
  timelineBasis: string;
  document: OverlayDocument;
  width: number;
  height: number;
  frameRate: { num: number; den: number };
  totalFrames: number;
  clips: OverlayRenderClip[];
}
export interface OverlayFrame {
  clipId: string;
  assetId: string;
  outputFrame: number;
  localFrame: number;
  sourceTick: number;
  x: number;
  y: number;
  width: number;
  height: number;
  opacityByte: number;
}

/** Binds placement to the authoritative picture timeline, including later
 * retimed video span fields. Independent audio edits do not affect V2 timing.
 */
export function overlayTimelineBasis(plan: RenderPlan): string {
  return JSON.stringify({ version: plan.version, frameRate: plan.frameRate,
    width: plan.width, height: plan.height, totalTicks: plan.totalTicks,
    totalFrames: plan.totalFrames, videoSpans: plan.videoSpans });
}
function onlyKeys(value: object, keys: readonly string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error("叠加文档含未支持的效果属性");
}
function normalized(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`${label}必须是 0 到 1 的归一化值`);
}
function tick(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }

/** Single V2 over V1; no layer overlap, crop/rotation/speed/hidden audio.
 * Static containing box and linearly interpolated x/y/opacity, quantized to
 * the actual even pixel grid and alpha byte at the output frame.
 */
export function compileOverlay(document: OverlayDocument, plan: RenderPlan): OverlayPlan {
  if (document.version !== 1 || !Array.isArray(document.clips)) throw new Error("叠加轨文档格式无效");
  onlyKeys(document, ["version", "clips"]);
  const frameTick = ticksPerFrame(plan.frameRate);
  if (![plan.width, plan.height].every((n) => Number.isSafeInteger(n) && n > 0 && n % 2 === 0) ||
      !Number.isSafeInteger(plan.totalFrames) || plan.totalFrames < 1 ||
      frameToTick(plan.totalFrames, plan.frameRate) !== plan.totalTicks) throw new Error("叠加轨需要有效主画幅与帧时间线");
  const ids = new Set<string>();
  const clips: OverlayRenderClip[] = [];
  const input: OverlayDocument = { version: 1, clips: [] };
  for (const clip of document.clips) {
    onlyKeys(clip, ["id", "assetId", "sha256", "kind", "sourceInTick", "sourceOutTick", "timelineStartTick", "timelineEndTick", "width", "height", "keyframes"]);
    if (typeof clip.id !== "string" || !clip.id || ids.has(clip.id) ||
        typeof clip.assetId !== "string" || !clip.assetId || !/^[a-f0-9]{64}$/.test(clip.sha256)) {
      throw new Error("叠加素材身份缺失或重复");
    }
    ids.add(clip.id);
    const { sourceInTick, sourceOutTick, timelineStartTick, timelineEndTick } = clip;
    if (![sourceInTick, sourceOutTick, timelineStartTick, timelineEndTick].every(tick) ||
        timelineEndTick <= timelineStartTick || timelineEndTick > plan.totalTicks ||
        timelineStartTick % frameTick || timelineEndTick % frameTick) {
      throw new Error("叠加呈现区间必须为主画面内的半开整帧区间");
    }
    if (clip.kind === "still") {
      if (sourceInTick !== 0 || sourceOutTick !== 0) throw new Error("静态叠加图没有固有源时长");
    } else if (clip.kind === "video") {
      if (sourceOutTick <= sourceInTick || sourceOutTick - sourceInTick !== timelineEndTick - timelineStartTick) {
        throw new Error("当前视频叠加仅支持 1× 非空源区间");
      }
    } else throw new Error("未支持的叠加素材类型");
    normalized(clip.width, "叠加宽度"); normalized(clip.height, "叠加高度");
    const width = Math.floor(clip.width * plan.width / 2) * 2;
    const height = Math.floor(clip.height * plan.height / 2) * 2;
    if (width < 2 || height < 2) throw new Error("叠加画面不足两个输出像素");
    const startFrame = timelineStartTick / frameTick, endFrame = timelineEndTick / frameTick;
    if (!Array.isArray(clip.keyframes) || !clip.keyframes.length || clip.keyframes[0]?.frameOffset !== 0) {
      throw new Error("叠加关键帧须从片段首帧开始");
    }
    const keyframes: PixelKeyframe[] = [];
    let previous = -1;
    for (const key of clip.keyframes) {
      onlyKeys(key, ["frameOffset", "x", "y", "opacity"]);
      if (!tick(key.frameOffset) || key.frameOffset <= previous || key.frameOffset >= endFrame - startFrame) {
        throw new Error("叠加关键帧须严格递增且在片段内");
      }
      normalized(key.x, "叠加 X"); normalized(key.y, "叠加 Y"); normalized(key.opacity, "叠加不透明度");
      if (key.x + clip.width > 1 || key.y + clip.height > 1) throw new Error("叠加画框超出主画面");
      const x2 = Math.floor(key.x * plan.width / 2), y2 = Math.floor(key.y * plan.height / 2);
      const alpha = Math.round(key.opacity * 255);
      // FFmpeg expressions use doubles. Constrain only numerically unsafe
      // interpolation products, not an arbitrary duration or keyframe count.
      const safeProduct = BigInt(Math.max(plan.width, plan.height, 255)) * BigInt(key.frameOffset - previous);
      if (safeProduct > (1n << 51n)) throw new Error("关键帧间隔超出精确合成数值范围");
      keyframes.push({ frameOffset: key.frameOffset, x2, y2, alpha });
      previous = key.frameOffset;
    }
    input.clips.push({ id: clip.id, assetId: clip.assetId, sha256: clip.sha256, kind: clip.kind,
      sourceInTick, sourceOutTick, timelineStartTick, timelineEndTick, width: clip.width, height: clip.height,
      keyframes: clip.keyframes.map(({ frameOffset, x, y, opacity }) => ({ frameOffset, x, y, opacity })) });
    clips.push({ id: clip.id, assetId: clip.assetId, sha256: clip.sha256, kind: clip.kind,
      sourceInTick, sourceOutTick, startFrame, endFrame, width, height, keyframes });
  }
  clips.sort((a,b) => a.startFrame - b.startFrame);
  if (clips.some((clip, i) => i > 0 && clip.startFrame < clips[i - 1]!.endFrame)) {
    throw new Error("当前 V2 仅支持不重叠片段；未静默选择或混合层顺序");
  }
  return { version: 1, timelineBasis: overlayTimelineBasis(plan), document: input,
    width: plan.width, height: plan.height, frameRate: { ...plan.frameRate }, totalFrames: plan.totalFrames, clips };
}
type Channel = "x2" | "y2" | "alpha";

function interpolate(keys: PixelKeyframe[], channel: Channel, frame: number): number {
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1]!, b = keys[i]!;
    if (frame < b.frameOffset) {
      const numerator = BigInt(a[channel]) * BigInt(b.frameOffset - frame) +
        BigInt(b[channel]) * BigInt(frame - a.frameOffset);
      return Number(numerator / BigInt(b.frameOffset - a.frameOffset));
    }
  }
  return keys.at(-1)![channel];
}

/** Same integer piecewise interpolation used by the actual FFmpeg expression. */
export function overlayChannelExpression(keys: PixelKeyframe[], channel: Channel, variable: string): string {
  let value = String(keys.at(-1)![channel]);
  for (let i = keys.length - 1; i > 0; i--) {
    const a = keys[i - 1]!, b = keys[i]!;
    value = `if(lt(${variable},${b.frameOffset}),floor((${a[channel]}*(${b.frameOffset}-(${variable}))+${b[channel]}*((${variable})-${a.frameOffset}))/${b.frameOffset - a.frameOffset}),${value})`;
  }
  return value;
}

export function sampleOverlayFrame(plan: OverlayPlan, frame: number): OverlayFrame | null {
  if (!tick(frame) || frame >= plan.totalFrames) throw new Error("叠加采样帧不在主时间线内");
  const clip = plan.clips.find((candidate) => frame >= candidate.startFrame && frame < candidate.endFrame);
  if (!clip) return null;
  const localFrame = frame - clip.startFrame;
  return { clipId: clip.id, assetId: clip.assetId, outputFrame: frame, localFrame,
    sourceTick: clip.kind === "still" ? 0 : clip.sourceInTick + frameToTick(localFrame, plan.frameRate),
    x: interpolate(clip.keyframes, "x2", localFrame) * 2, y: interpolate(clip.keyframes, "y2", localFrame) * 2,
    width: clip.width, height: clip.height, opacityByte: interpolate(clip.keyframes, "alpha", localFrame) };
}
