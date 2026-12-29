import { z } from "zod";
import { createHash } from "node:crypto";
import { canonicalJson } from "../core/json";
import { isRetimed, type RenderPlan, type VideoRenderSpan } from "../timeline";
import type { SubtitleDocument } from "../subtitles";

export interface DeliveryBundleRequest {
  projectId: string;
  episodeId: string;
  revision: number;
  assets: readonly { id: string; sha256: string; byteLength: number }[];
  variants: readonly { language: string; plan: RenderPlan; subtitles: SubtitleDocument }[];
  /** Active effects outside the supplied finalized plan must be declared, not silently discarded. */
  unsupportedFeatures?: readonly string[];
}

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = integer.refine(v => v > 0);
const id = z.string().min(1).max(1024);
const language = z.string().regex(/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8}){0,5}$/);
const file = z.object({ path: z.string().min(1).max(128), sha256: sha, byteLength: positive }).strict();
const format = z.object({ width: positive, height: positive, frameRate: z.object({ num: positive, den: positive }).strict(), frames: positive, totalTicks: positive }).strict();
const span = z.object({ clipId: id, assetId: id, sourceInTick: integer, sourceOutTick: positive,
  timelineStartTick: integer, timelineEndTick: positive, gain: z.number().finite().min(0).max(2) }).strict();
const audioSpan = span.extend({ role: z.enum(["dialogue", "ambience", "sfx", "music"]).optional() }).strict();
const nativeSpan = span.extend({ participation: z.enum(["native-mix", "clean-ambient"]) }).strict();
const variant = z.object({
  language, planDigest: sha, subtitleDigest: sha, pictureId: id, pictureBasisDigest: sha, decodedPictureSha256: sha,
  format, samples48k: positive, audioMode: z.enum(["native", "tracks", "mixed"]),
  nativeAudio: z.array(nativeSpan), cleanME: z.literal(false),
  mp4: file, pcmMix: file, srt: file, ass: file,
  subtitleCueCount: integer, subtitleWarnings: z.array(z.object({ code: id, lineId: id, message: id }).strict()),
  voiceEvidence: z.object({ declaredLines: integer, verifiedPlacements: integer, spokenContentVerified: z.literal(false) }).strict(),
  independentTracks: z.array(z.object({ trackId: id, spans: z.array(audioSpan).min(1), wav: file }).strict()),
}).strict();
const picture = z.object({ id, basisDigest: sha, decodedPictureSha256: sha, format, videoOnly: file }).strict();
const body = z.object({
  schema: z.literal("aivora-multilingual-delivery-v1"), projectId: id, episodeId: id, revision: integer,
  snapshotDigest: sha,
  sources: z.array(z.object({ id, sha256: sha, byteLength: positive }).strict()).min(1),
  pictures: z.array(picture).min(1).max(12), variants: z.array(variant).min(1).max(12),
  nativeAudioPolicy: z.literal("declared-ownership-no-source-separation"),
  picturePolicy: z.literal("decoded-yuv420p-sha256-plus-exact-source-cut-basis"),
  deliveryPolicy: z.literal("unburned-subtitle-sidecars-unmodified-mix"),
  receivingClient: z.literal("not-tested"),
}).strict();
const full = body.extend({ manifestDigest: sha }).strict();

export type FileEvidence = z.infer<typeof file>;
export type VideoFormat = z.infer<typeof format>;
export type PictureEvidence = z.infer<typeof picture>;
export type LanguageEvidence = z.infer<typeof variant>;
export type BundleBody = z.infer<typeof body>;
export type DeliveryBundleManifest = z.infer<typeof full>;
export const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
export const ordinal = (index: number) => String(index + 1).padStart(2, "0");

export function validateRequest(request: DeliveryBundleRequest): void {
  id.parse(request.projectId); id.parse(request.episodeId); integer.parse(request.revision);
  if (request.unsupportedFeatures?.length) throw new Error("交付包含当前未支持功能，请明确选择支持的交付范围。");
  if (!Array.isArray(request.variants) || !request.variants.length || request.variants.length > 12) {
    throw new Error("交付语种数量无效。");
  }
  const languages = new Set<string>();
  const assets = new Set<string>();
  for (const asset of request.assets) {
    id.parse(asset.id); sha.parse(asset.sha256); positive.parse(asset.byteLength);
    if (assets.has(asset.id)) throw new Error("交付素材 ID 重复。");
    assets.add(asset.id);
  }
  for (const v of request.variants) {
    language.parse(v.language);
    if (languages.has(v.language.toLowerCase()) || v.subtitles.language !== v.language) throw new Error("交付语种与字幕版本不一致或重复。");
    languages.add(v.language.toLowerCase());
    if(v.plan.transitions.length)throw new Error("此多语交付尚未验证叠化，不能静默交付硬切。");
    if(v.plan.videoSpans.some((span:VideoRenderSpan)=>isRetimed(span.retime)))throw new Error("此多语交付尚未验证变速/定格，不能静默交付错误源区间。");
    for (const span of [...v.plan.videoSpans, ...v.plan.audioSpans]) {
      if (!assets.has(span.assetId)) throw new Error("交付时间线引用未核实素材。");
    }
  }
}

function checkPath(value: FileEvidence, expected: string): void {
  if (value.path !== expected) throw new Error("交付包相对路径不一致。");
}
function checkMediaFormat(value: VideoFormat): void {
  if (BigInt(value.frames) * 240000n * BigInt(value.frameRate.den) !==
      BigInt(value.totalTicks) * BigInt(value.frameRate.num)) throw new Error("交付画面时间基不一致。");
}

export function validateManifest(value: unknown): DeliveryBundleManifest {
  const manifest = full.parse(value);
  const { manifestDigest, ...content } = manifest;
  if (digest(content) !== manifestDigest) throw new Error("交付包清单摘要不一致。");
  if (new Set(manifest.sources.map(s => s.id)).size !== manifest.sources.length ||
      new Set(manifest.variants.map(v => v.language.toLowerCase())).size !== manifest.variants.length) throw new Error("交付清单身份重复。");
  const pictures = new Map<string, PictureEvidence>();
  for (const [i, p] of manifest.pictures.entries()) {
    const expectedId = "picture-" + ordinal(i);
    if (p.id !== expectedId) throw new Error("交付画面身份不一致。");
    checkPath(p.videoOnly, expectedId + ".mp4");
    checkMediaFormat(p.format);
    pictures.set(p.id, p);
  }
  for (const [i, v] of manifest.variants.entries()) {
    const path = "variant-" + ordinal(i) + "/";
    checkPath(v.mp4, path + "film.mp4"); checkPath(v.pcmMix, path + "mix.wav");
    checkPath(v.srt, path + "subtitles.srt"); checkPath(v.ass, path + "subtitles.ass");
    checkMediaFormat(v.format);
    if (v.samples48k !== Math.ceil(v.format.totalTicks / 5) ||
        v.voiceEvidence.declaredLines !== v.voiceEvidence.verifiedPlacements) throw new Error("交付声音样本依据不一致。");
    const p = pictures.get(v.pictureId);
    if (!p || p.basisDigest !== v.pictureBasisDigest || p.decodedPictureSha256 !== v.decodedPictureSha256 ||
        digest(p.format) !== digest(v.format)) throw new Error("多语画面共享依据不一致。");
    const trackIds = new Set<string>();
    for (const [j, track] of v.independentTracks.entries()) {
      checkPath(track.wav, path + "track-" + ordinal(j) + ".wav");
      if (trackIds.has(track.trackId)) throw new Error("交付音轨 ID 重复。");
      trackIds.add(track.trackId);
    }
  }
  if (manifest.pictures.some(p => !manifest.variants.some(v => v.pictureId === p.id))) throw new Error("交付包含未关联画面。");
  return manifest;
}
