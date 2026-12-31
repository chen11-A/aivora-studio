import { z } from "zod";
import { createHash } from "node:crypto";
import { canonicalJson } from "../core/json";
import {originalSpan} from "../timeline";
import { compileDialogueDucking, DUCK_GAIN_DB, DUCK_ATTACK_SAMPLES, DUCK_RELEASE_SAMPLES, frameToTick, validateAudioOwnership, validateTransitions, validateVideoTiming, type RenderPlan } from "../timeline";
import { compileOverlay, type OverlayPlan } from "../overlay/domain";
import type { SubtitleDocument } from "../subtitles";
import {languagePictureReviewSchema,type LanguagePictureReview} from "../production/language-picture";

export interface DeliveryBundleRequest {
  projectId: string;
  episodeId: string;
  revision: number;
  assets: readonly { id: string; sha256: string; byteLength: number }[];
  variants: readonly { language: string; plan: RenderPlan; subtitles: SubtitleDocument; overlay?: OverlayPlan; manualPictureReviews?:readonly LanguagePictureReview[] }[];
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
const audioSpan = span.extend({ pan: z.number().finite().min(-1).max(1).optional(), role: z.enum(["dialogue", "ambience", "sfx", "music"]).optional() }).strict();
const nativeSpan = span.extend({ participation: z.enum(["native-mix", "clean-ambient"]),
  lockedSource:z.object({assetId:id,takeId:id,sha256:sha,sourceInTick:integer,sourceOutTick:positive,
    pictureInTick:integer,originalStartTick:integer,firstSample:integer}).strict().optional() }).strict();
const manualPictureEvidence=languagePictureReviewSchema.extend({originalDecodedSha256:sha,candidateDecodedSha256:sha}).strict();
const variant = z.object({
  language, planDigest: sha, subtitleDigest: sha, pictureId: id, pictureBasisDigest: sha, decodedPictureSha256: sha,
  format, samples48k: positive, audioMode: z.enum(["native", "tracks", "mixed"]),
  nativeAudio: z.array(nativeSpan), cleanME: z.literal(false),
  dialogueDucking: z.object({ mode: z.literal("declared-dialogue-placement"), attenuationDb: z.literal(DUCK_GAIN_DB),
    attackSamples: z.literal(DUCK_ATTACK_SAMPLES), releaseSamples: z.literal(DUCK_RELEASE_SAMPLES),
    ranges: z.array(z.object({ startSample: integer, endSample: positive }).strict()) }).strict().optional(),
  mp4: file, pcmMix: file, srt: file, ass: file,
  subtitleCueCount: integer, subtitleWarnings: z.array(z.object({ code: id, lineId: id, message: id }).strict()),
  voiceEvidence: z.object({ declaredLines: integer, verifiedPlacements: integer, spokenContentVerified: z.literal(false) }).strict(),
  independentTracks: z.array(z.object({ trackId: id, spans: z.array(audioSpan).min(1), wav: file }).strict()),
  manualPictureReviews:z.array(manualPictureEvidence).min(1).optional(),
}).strict();
const rate = z.object({ num: positive, den: positive }).strict();
const retime = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("speed"),num: positive,den: positive }).strict(),
  z.object({ kind: z.literal("hold"), outputFrames: positive }).strict(),
]);
const transitionIn = z.object({ kind: z.literal("dissolve"),frames: positive,leftClipId:id }).strict();
const cut = z.object({ trackId:id,clipId:id,assetId:id,sha256:sha,originClipId:id.optional(),shotId:id.optional(),takeId:id.optional(),
  sourceInTick:integer,sourceOutTick:positive,timelineStartTick:integer,timelineEndTick:positive,
  outputStartFrame:integer,outputFrames:positive,retime:retime.optional(),transitionIn:transitionIn.optional() }).strict();
const transition = z.object({ kind:z.literal("dissolve"),frames:positive,leftClipId:id,rightClipId:id,
  startFrame:integer,endFrame:positive,sourceInTick:integer }).strict();
const overlayClip = z.object({ id,assetId:id,sha256:sha,kind:z.enum(["still","video"]),
  sourceInTick:integer,sourceOutTick:integer,startFrame:integer,endFrame:positive,width:positive,height:positive,
  keyframes:z.array(z.object({frameOffset:integer,x2:integer,y2:integer,alpha:integer.max(255)}).strict()).min(1) }).strict();
const pictureBasis = z.object({ format,cuts:z.array(cut).min(1),transitions:z.array(transition),overlays:z.array(overlayClip) }).strict();
// Actual source probe metadata is required in v2; old v1 packages retain
// their original manifest bytes and verification policy.
const source = z.object({id,sha256:sha,byteLength:positive,kind:z.enum(["image","video","audio"]).optional(),
  durationTick:integer.optional(),video:z.object({frameRate:rate,frameCount:positive}).strict().optional()}).strict();
const picture = z.object({ id, basisDigest: sha, decodedPictureSha256: sha, format, videoOnly: file, basis: pictureBasis.optional() }).strict();
const body = z.object({
  schema: z.enum(["aivora-multilingual-delivery-v1","aivora-multilingual-delivery-v2"]), projectId: id, episodeId: id, revision: integer,
  snapshotDigest: sha,
  sources: z.array(source).min(1),
  pictures: z.array(picture).min(1).max(12), variants: z.array(variant).min(1).max(12),
  nativeAudioPolicy: z.literal("declared-ownership-no-source-separation"),
  picturePolicy: z.enum(["decoded-yuv420p-sha256-plus-exact-source-cut-basis","decoded-yuv420p-sha256-plus-baked-picture-basis"]),
  deliveryPolicy: z.literal("unburned-subtitle-sidecars-unmodified-mix"),
  receivingClient: z.literal("not-tested"),
}).strict();
const full = body.extend({ manifestDigest: sha }).strict();

export type FileEvidence = z.infer<typeof file>;
export type VideoFormat = z.infer<typeof format>;
export type PictureEvidence = z.infer<typeof picture>;
export type PictureBasisEvidence = z.infer<typeof pictureBasis>;
export type SourceEvidence = z.infer<typeof source>;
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
  const assets = new Map<string,string>();
  for (const asset of request.assets) {
    id.parse(asset.id); sha.parse(asset.sha256); positive.parse(asset.byteLength);
    if (assets.has(asset.id)) throw new Error("交付素材 ID 重复。");
    assets.set(asset.id,asset.sha256);
  }
  for (const v of request.variants) {
    language.parse(v.language);
    if (languages.has(v.language.toLowerCase()) || v.subtitles.language !== v.language) throw new Error("交付语种与字幕版本不一致或重复。");
    languages.add(v.language.toLowerCase());
    const reviews=languagePictureReviewSchema.array().parse(v.manualPictureReviews??[]);
    if(new Set(reviews.map(r=>r.shotId)).size!==reviews.length||reviews.some(r=>r.projectId!==request.projectId||r.episodeId!==request.episodeId||r.revision!==request.revision||r.language!==v.language||assets.get(r.original.assetId)!==r.original.sha256||assets.get(r.candidate.assetId)!==r.candidate.sha256||r.voices.some(voice=>assets.get(voice.assetId)!==voice.sha256)))throw Error("语种回片确认与交付范围或素材不一致。");
    for (const span of v.plan.videoSpans) validateVideoTiming(span,v.plan.frameRate);
    validateTransitions(v.plan); validateAudioOwnership(v.plan); compileDialogueDucking(v.plan);
    if (v.overlay) {
      const verified = compileOverlay(v.overlay.document,v.plan);
      if (digest(verified) !== digest(v.overlay)) throw new Error("交付叠加轨依据已失效。");
      for (const clip of verified.clips) if (assets.get(clip.assetId) !== clip.sha256) throw new Error("交付叠加素材摘要未核实。");
    }
    for (const span of [...v.plan.videoSpans, ...v.plan.audioSpans]) {
      if (!assets.has(span.assetId)) throw new Error("交付时间线引用未核实素材。");
    }
    for(const s of v.plan.videoSpans)if(s.lockedSource&&assets.get(s.lockedSource.assetId)!==s.lockedSource.sha256)
      throw Error("交付保声来源未核实。");
  }
}

function checkPath(value: FileEvidence, expected: string): void {
  if (value.path !== expected) throw new Error("交付包相对路径不一致。");
}
function checkMediaFormat(value: VideoFormat): void {
  if (BigInt(value.frames) * 240000n * BigInt(value.frameRate.den) !==
      BigInt(value.totalTicks) * BigInt(value.frameRate.num)) throw new Error("交付画面时间基不一致。");
}

function sourceBound(sources: Map<string, SourceEvidence>, assetId: string, out: number,
  kind?: "video"|"image", hash?:string): SourceEvidence {
  const s = sources.get(assetId);
  if (!s || s.durationTick === undefined || !s.kind || out>s.durationTick || (kind && s.kind!==kind) ||
      (hash && s.sha256!==hash)) throw new Error("烘焙画面或声音的原始素材区间/摘要不一致。");
  return s;
}
function validateSourceEvidence(s:SourceEvidence):void {
  if (!s.kind || s.durationTick===undefined ||
      (s.kind==="image" ? s.durationTick!==0 : s.durationTick<=0) ||
      (s.kind==="video" ? !s.video || frameToTick(s.video.frameCount,s.video.frameRate)!==s.durationTick : s.video!==undefined)) {
    throw new Error("交付源素材实际探测依据无效。");
  }
}
function validateBakedPicture(p:PictureEvidence,sources:Map<string,SourceEvidence>):void {
  const basis=p.basis;
  if(!basis || digest(basis)!==p.basisDigest || digest(basis.format)!==digest(p.format)) {
    throw new Error("烘焙画面依据摘要不一致。");
  }
  let cursor=0;
  const ids=new Set<string>();
  for(const cut of basis.cuts){
    if(ids.has(cut.clipId)||cut.outputStartFrame!==cursor)throw new Error("烘焙画面源片段重复或有缺口。");
    ids.add(cut.clipId);validateVideoTiming(cut,p.format.frameRate);
    sourceBound(sources,cut.assetId,cut.sourceOutTick,"video",cut.sha256);
    cursor+=cut.outputFrames;
  }
  if(cursor!==p.format.frames)throw new Error("烘焙画面源片段总帧数不一致。");
  validateTransitions({frameRate:p.format.frameRate,videoSpans:basis.cuts,transitions:basis.transitions});
  let previousEnd=0;
  const overlayIds=new Set<string>();
  for(const clip of basis.overlays){
    const still=clip.kind==="still";
    sourceBound(sources,clip.assetId,clip.sourceOutTick,still?"image":"video",clip.sha256);
    if(overlayIds.has(clip.id)||clip.startFrame<previousEnd||clip.endFrame<=clip.startFrame||
      clip.endFrame>p.format.frames||clip.width%2||clip.height%2||
      (still?clip.sourceInTick!==0||clip.sourceOutTick!==0:
        clip.sourceOutTick-clip.sourceInTick!==frameToTick(clip.endFrame-clip.startFrame,p.format.frameRate))) {
      throw new Error("烘焙叠加区间或素材依据不一致。");
    }
    overlayIds.add(clip.id);previousEnd=clip.endFrame;
    let key=-1;
    for(const k of clip.keyframes){
      if(k.frameOffset<=key||k.frameOffset>=clip.endFrame-clip.startFrame||(key===-1&&k.frameOffset!==0)||
         k.x2*2+clip.width>p.format.width||k.y2*2+clip.height>p.format.height)throw new Error("烘焙叠加关键帧依据无效。");
      key=k.frameOffset;
    }
  }
}
function validateBakedAudio(v:LanguageEvidence,p:PictureEvidence,sources:Map<string,SourceEvidence>):void{
  const cuts=p.basis!.cuts;
  const native=new Map(v.nativeAudio.map(s=>[s.clipId,s]));
  if(native.size!==v.nativeAudio.length)throw new Error("原声音频依据重复。");
  for(const s of v.nativeAudio){
    const picture=cuts.find(c=>c.clipId===s.clipId);
    const cut=picture&&originalSpan({...picture,lockedSource:s.lockedSource});
    if(s.lockedSource)sourceBound(sources,s.assetId,s.sourceOutTick,"video",s.lockedSource.sha256);
    if(!cut||cut.assetId!==s.assetId||cut.sourceInTick!==s.sourceInTick||cut.sourceOutTick!==s.sourceOutTick||
       cut.timelineStartTick!==s.timelineStartTick||cut.timelineEndTick!==s.timelineEndTick)throw new Error("原声依据与烘焙主画面不一致。");
  }
  const audioSpans=v.independentTracks.flatMap(track=>{
    let end=0;
    return track.spans.map(span=>{
      const source=sourceBound(sources,span.assetId,span.sourceOutTick);
      if(source.kind==="image"||span.sourceOutTick<=span.sourceInTick||
          span.timelineStartTick<end||span.timelineEndTick>v.format.totalTicks||
          span.sourceOutTick-span.sourceInTick!==span.timelineEndTick-span.timelineStartTick||
          [span.sourceInTick,span.sourceOutTick,span.timelineStartTick,span.timelineEndTick].some(n=>n%5)) {
        throw new Error("独立声音源区间或样本网格无效。");
      }
      end=span.timelineEndTick;return {...span,trackId:track.trackId};
    });
  });
  const videoSpans=cuts.map(cut=>{const s=native.get(cut.clipId); return {...cut,...(s?.lockedSource?{lockedSource:s.lockedSource}:{}),...(s?{nativeAudio:{participation:s.participation,gain:s.gain}}:{})};});
  for(const span of videoSpans)validateVideoTiming(span,p.format.frameRate);
  validateAudioOwnership({audioMode:v.audioMode,videoSpans,audioSpans});
  if (v.dialogueDucking && digest(v.dialogueDucking) !== digest(compileDialogueDucking({ dialogueDucking:true, audioSpans, totalAudioSamples48k:v.samples48k }))) {
    throw new Error("对白优先分轨包络与实际对白放置不一致。");
  }
}

export function validateManifest(value: unknown): DeliveryBundleManifest {
  const manifest = full.parse(value);
  const { manifestDigest, ...content } = manifest;
  if (digest(content) !== manifestDigest) throw new Error("交付包清单摘要不一致。");
  if (new Set(manifest.sources.map(s => s.id)).size !== manifest.sources.length ||
      new Set(manifest.variants.map(v => v.language.toLowerCase())).size !== manifest.variants.length) throw new Error("交付清单身份重复。");
  const baked = manifest.schema==="aivora-multilingual-delivery-v2";
  if (!baked && manifest.variants.some(v=>v.manualPictureReviews)) throw Error("旧交付版本无语种回片依据。");
  if (!baked && manifest.variants.some(v=>v.dialogueDucking)) throw new Error("旧交付版本不支持对白优先包络。");
  if (manifest.picturePolicy !== (baked?"decoded-yuv420p-sha256-plus-baked-picture-basis":"decoded-yuv420p-sha256-plus-exact-source-cut-basis")) throw new Error("交付画面策略与清单版本不一致。");
  const sources=new Map(manifest.sources.map(s=>[s.id,s]));
  if(baked)for(const s of sources.values())validateSourceEvidence(s);
  const pictures = new Map<string, PictureEvidence>();
  for (const [i, p] of manifest.pictures.entries()) {
    const expectedId = "picture-" + ordinal(i);
    if (p.id !== expectedId) throw new Error("交付画面身份不一致。");
    checkPath(p.videoOnly, expectedId + ".mp4");
    checkMediaFormat(p.format);
    if(baked)validateBakedPicture(p,sources);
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
    if(baked)validateBakedAudio(v,p,sources);
    const reviews=v.manualPictureReviews??[];
    if(new Set(reviews.map(r=>r.shotId)).size!==reviews.length)throw Error("语种回片镜头重复。");
    for(const r of reviews){
      const cut=p.basis?.cuts.find(c=>c.clipId===r.clipId);
      if(r.projectId!==manifest.projectId||r.episodeId!==manifest.episodeId||r.revision!==manifest.revision||r.language!==v.language||
        r.originalDecodedSha256===r.candidateDecodedSha256||r.original.assetId===r.candidate.assetId||!cut||cut.shotId!==r.shotId||cut.takeId!==r.candidate.takeId||cut.assetId!==r.candidate.assetId||
        cut.sourceInTick!==r.candidate.sourceInTick||cut.sourceOutTick!==r.candidate.sourceOutTick||cut.timelineStartTick!==r.timelineStartTick||cut.timelineEndTick!==r.timelineEndTick||
        cut.retime||p.basis?.transitions.some(t=>t.leftClipId===cut.clipId||t.rightClipId===cut.clipId)||v.nativeAudio.some(a=>a.clipId===cut.clipId))throw Error("语种回片与实际交付画面范围不一致。");
      for(const input of [r.original,r.candidate]){
        sourceBound(sources,input.assetId,input.sourceOutTick,"video",input.sha256);
        if(input.sourceOutTick-input.sourceInTick!==r.timelineEndTick-r.timelineStartTick)throw Error("语种回片源区间不等长。");
      }
      if(new Set(r.voices.map(voice=>voice.lineId)).size!==r.voices.length)throw Error("语种回片配音依据重复。");
      for(const voice of r.voices){
        const asset=sourceBound(sources,voice.assetId,voice.sourceOutTick,undefined,voice.sha256);
        if(asset.kind!=="audio"||voice.timelineStartTick<r.timelineStartTick||voice.timelineStartTick+voice.sourceOutTick-voice.sourceInTick>r.timelineEndTick||
          v.independentTracks.flatMap(track=>track.spans).filter(s=>s.assetId===voice.assetId&&s.sourceInTick===voice.sourceInTick&&s.sourceOutTick===voice.sourceOutTick&&s.timelineStartTick===voice.timelineStartTick&&s.role==="dialogue"&&s.gain===1).length!==1)throw Error("语种回片配音不对应实际交付音轨。");
      }
    }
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
