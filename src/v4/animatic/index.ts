import { createHash } from "node:crypto";
import { copyFile, realpath, stat } from "node:fs/promises";
import { COPYFILE_EXCL } from "node:constants";
import { dirname, join, resolve } from "node:path";
import { audioSampleAtOrAfterTick, compileTimeline, ticksPerFrame, TICKS_PER_SECOND } from "../timeline";
import { exportMp4, probeMedia } from "../media";
import type { ExportResult, MediaTools, ResolveMedia } from "../media";
import { checkAbort, fingerprint, LOCAL_INPUT_OPTIONS, publishNew, runMedia } from "../media/process";
import { writeCard } from "./card";

export type AnimaticReference = { assetId: string; sha256: string };
export type PlannedDialogue = { beatId?:string; speakerId: string; text: string };
/** Explicit per-render selection. It never changes an adopted formal audio track. */
export type AnimaticVoiceSelection = {shotId:string;beatId:string;speakerId:string;assetId:string;sha256:string;sourceInTick:number;sourceOutTick:number};
export type AnimaticGuideVoice = Omit<AnimaticVoiceSelection,"shotId"> & {
  /** Plan cue window and actual placement relative to this shot. */
  cueStartTick:number;cueEndTick:number;shotOffsetTick:number;
};
export type AnimaticShot = {
  sceneId: string;
  shotId: string;
  durationTick: number;
  reference?: AnimaticReference;
  dialogue: PlannedDialogue[];
  guideVoices?: AnimaticGuideVoice[];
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
  guideVoices?: AnimaticGuideVoice[];
};
export type AnimaticResult = ExportResult & {
  basisDigest: string;
  shots: AnimaticSpan[];
  audio: "silent-planned-dialogue" | "temporary-guide-voice";
};

function validTick(value:number):boolean{return Number.isSafeInteger(value)&&value>=0;}
function validateGuides(shot:AnimaticShot,start:number,frameTick:number):AnimaticGuideVoice[]{
  if(shot.guideVoices===undefined)return [];
  if(!Array.isArray(shot.guideVoices))throw new Error("临时对白选择格式无效");
  const seen=new Set<string>();
  const guides=shot.guideVoices.map(voice=>{
    if(typeof voice.beatId!=="string"||!voice.beatId||seen.has(voice.beatId)||typeof voice.speakerId!=="string"||
      typeof voice.assetId!=="string"||!voice.assetId||!/^[0-9a-f]{64}$/.test(voice.sha256)||
      shot.dialogue.filter(line=>line.beatId===voice.beatId&&line.speakerId===voice.speakerId).length!==1){
      throw new Error("临时对白未绑定唯一的当前计划节拍和角色");
    }
    seen.add(voice.beatId);
    const {sourceInTick,sourceOutTick,cueStartTick,cueEndTick,shotOffsetTick}=voice;
    if(![sourceInTick,sourceOutTick,cueStartTick,cueEndTick,shotOffsetTick].every(validTick)||
      sourceOutTick<=sourceInTick||sourceInTick%5||sourceOutTick%5||
      cueStartTick%frameTick||cueEndTick%frameTick||cueEndTick<=cueStartTick||cueEndTick>shot.durationTick||
      shotOffsetTick<cueStartTick||(start+shotOffsetTick)%5||
      shotOffsetTick+sourceOutTick-sourceInTick>cueEndTick){
      throw new Error("临时对白源区间或实际时长不适合计划对白窗口，未自动截断或变速");
    }
    // First real audio sample may be at most four ticks after the planned cue.
    if(shotOffsetTick!==audioSampleAtOrAfterTick(start+cueStartTick)*5-start)throw new Error("临时对白起点与已确认计划窗口不符");
    return {beatId:voice.beatId,speakerId:voice.speakerId,assetId:voice.assetId,sha256:voice.sha256,
      sourceInTick,sourceOutTick,cueStartTick,cueEndTick,shotOffsetTick};
  }).sort((a,b)=>a.shotOffsetTick-b.shotOffsetTick);
  for(let i=1;i<guides.length;i++){
    const left=guides[i-1]!,right=guides[i]!;
    if(left.shotOffsetTick+left.sourceOutTick-left.sourceInTick>right.shotOffsetTick)throw new Error("临时对白窗口不能重叠");
  }
  return guides;
}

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
      const start = total;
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
        typeof line.speakerId !== "string" || typeof line.text !== "string" ||
        (line.beatId!==undefined && (typeof line.beatId!=="string"||!line.beatId)))) {
        throw new Error("计划对白格式无效");
      }
      const selected=validateGuides(shot, start, step);
      return {
        sceneId, shotId, durationTick,
        ...(reference ? { reference: { assetId: reference.assetId, sha256: reference.sha256 } } : {}),
        dialogue: dialogue.map(({ beatId,speakerId,text }) => ({...(beatId?{beatId}:{}),speakerId,text})),
        ...(selected.length?{guideVoices:selected}:{}),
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
  return inputSnapshot(input).shots.map(({ sceneId, shotId, durationTick, dialogue, reference, guideVoices }) => {
    const start = cursor;
    cursor += durationTick;
    return { sceneId, shotId, timelineStartTick: start, timelineEndTick: cursor,
      visual: reference ? "reference" : "placeholder", dialogue, ...(reference ? { reference } : {}), ...(guideVoices?{guideVoices}:{}) };
  });
}

/** Shared exact presentation graph used by the animatic exporter and PCM
 * evidence. Guide-only asset identifiers are private and never project takes. */
export function compileAnimaticMediaPlan(input:AnimaticInput){
  const snap=inputSnapshot(input),shots=animaticSpans(snap);
  const clips=shots.map((span,index)=>({id:`animatic-video-${index}`,assetId:`animatic-video-${index}`,
    sourceInTick:0,sourceOutTick:span.timelineEndTick-span.timelineStartTick,timelineStartTick:span.timelineStartTick}));
  const guideBindings=shots.flatMap(span=>(span.guideVoices??[]).map(voice=>({
    shotId:span.shotId,voice,timelineStartTick:span.timelineStartTick+voice.shotOffsetTick,
  }))).map((binding,index)=>({...binding,internalAssetId:`animatic-voice-${index}`}));
  const tracks=[{id:"animatic",kind:"video" as const,clips},
    ...(guideBindings.length?[{id:"animatic-guide",kind:"audio" as const,clips:guideBindings.map(b=>({id:b.internalAssetId,
      assetId:b.internalAssetId,sourceInTick:b.voice.sourceInTick,sourceOutTick:b.voice.sourceOutTick,timelineStartTick:b.timelineStartTick,
      audioRole:"dialogue" as const,gain:1}))}]:[])];
  const plan=compileTimeline({version:1,frameRate:snap.frameRate,width:snap.width,height:snap.height,audioMode:"tracks",tracks});
  return {plan,shots,guideBindings};
}

async function verifiedSource(reference: AnimaticReference, resolver: ResolveMedia, signal?: AbortSignal, label="参考素材"): Promise<string> {
  checkAbort(signal);
  const path = await realpath(resolve(await resolver(reference.assetId)));
  if (!(await stat(path)).isFile() || (await fingerprint(path, signal)).sha256 !== reference.sha256) {
    throw new Error(`${label}已改变，预演未发布`);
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
  const {plan,shots,guideBindings}=compileAnimaticMediaPlan(input);
  const { width, height, frameRate } = input;
  const fps = `${frameRate.num}/${frameRate.den}`;
  const step = ticksPerFrame(frameRate);
  let result: ExportResult | undefined;
  await publishNew(outputPath, ".mp4", signal, async (temporary) => {
    const files = dirname(temporary);
    const clipFiles = new Map<string, string>();
    const guideSnapshots=new Map<string,{reference:AnimaticReference;path:string;durationTick:number}>();
    for(const binding of guideBindings){
      const reference={assetId:binding.voice.assetId,sha256:binding.voice.sha256};
      const key=JSON.stringify(reference);let source=guideSnapshots.get(key);
      if(!source){
        const path=join(files,`guide-${guideSnapshots.size}.wav`);
        await copyFile(await verifiedSource(reference,resolveAsset,signal,"临时对白素材"),path,COPYFILE_EXCL);
        if((await fingerprint(path,signal)).sha256!==reference.sha256)throw new Error("临时对白素材已改变，预演未发布");
        const probe=await probeMedia(path,tools,signal);
        if(probe.kind!=="audio"||probe.container!=="wav"||!probe.audio)throw new Error("临时对白须使用已导入真实 WAV 音频");
        // Do not trust only a WAV header; decoding must actually provide the
        // declared samples, otherwise the generic mixer could pad missing data.
        let samples=0n;
        await runMedia(tools.ffprobePath,["-v","error",...LOCAL_INPUT_OPTIONS,"-select_streams",String(probe.audio.streamIndex),
          "-show_frames","-show_entries","frame=nb_samples","-of","compact=p=0:nk=0",path],signal,line=>{
          const value=/(?:^|\|)nb_samples=(\d+)/.exec(line);
          if(value)samples+=BigInt(value[1]!);
        });
        const decodedTicks=samples*BigInt(TICKS_PER_SECOND)/BigInt(probe.audio.sampleRate);
        if(samples===0n||decodedTicks!==BigInt(probe.durationTick))throw new Error("临时对白 WAV 实际解码样本数与时长不一致，未自动补静音");
        source={reference,path,durationTick:probe.durationTick};guideSnapshots.set(key,source);
      }
      if(binding.voice.sourceOutTick>source.durationTick)throw new Error("临时对白源区间超出实测 WAV 时长");
      clipFiles.set(binding.internalAssetId,source.path);
    }
    const snapshots = new Map<string, { reference: AnimaticReference; path: string; streamIndex: number }>();
    for (const [index, span] of shots.entries()) {
      checkAbort(signal);
      const { reference } = span;
      const frameCount = (span.timelineEndTick - span.timelineStartTick) / step;
      const card = join(files, `card-${index}.ppm`);
      const still = join(files, `still-${index}.png`);
      const clip = join(files, `clip-${index}.mp4`);
      const bandHeight = await writeCard(card, width, height, index + 1, !!reference, !!span.guideVoices?.length);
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
      clipFiles.set(`animatic-video-${index}`,clip);
    }
    result = await exportMp4(plan, (id) => {
      const path = clipFiles.get(id);
      if (!path) throw new Error("分镜预演素材缺失");
      return path;
    }, temporary, tools, signal);
    // Validate live references again immediately before candidate publication; the rendered bytes
    // are from verified private copies, never from subsequently edited external media.
    for (const source of snapshots.values()) await verifiedSource(source.reference, resolveAsset, signal);
    for(const source of guideSnapshots.values())await verifiedSource(source.reference,resolveAsset,signal,"临时对白素材");
  });
  if (!result) throw new Error("分镜预演未产生结果");
  const published: ExportResult = result;
  return { ...published, path: resolve(outputPath), basisDigest, shots, audio: guideBindings.length?"temporary-guide-voice":"silent-planned-dialogue" };
}
