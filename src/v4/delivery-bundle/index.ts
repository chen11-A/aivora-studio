import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { exportMp4, probeMedia, renderPcm, renderIndependentStem, type MediaTools, type ResolveMedia } from "../media";
import { checkAbort, fingerprint, flushFile, LOCAL_INPUT_OPTIONS, runMedia } from "../media/process";
import { WAVE_INPUT_OPTIONS } from "../media/wave-input";
import { compileSubtitles, compileVoiceTracks, exportAss, exportSrt, parseAss, parseSrt } from "../subtitles";
import { compileDialogueDucking, originalSpan, ticksPerFrame, type RenderPlan } from "../timeline";
import type { OverlayPlan } from "../overlay/domain";
import type {LanguagePictureReview} from "../production/language-picture";
import {
  digest, ordinal, validateManifest, validateRequest, type BundleBody, type DeliveryBundleManifest,
  type DeliveryBundleRequest, type FileEvidence, type LanguageEvidence, type PictureEvidence, type PictureBasisEvidence, type SourceEvidence, type VideoFormat,
} from "./contracts";
export * from "./contracts";

function videoFormat(plan: RenderPlan): VideoFormat {
  return { width: plan.width, height: plan.height, frameRate: { ...plan.frameRate }, frames: plan.totalFrames, totalTicks: plan.totalTicks };
}
async function decodedPictureHash(path: string, tools: MediaTools, signal?: AbortSignal): Promise<string> {
  const result = await runMedia(tools.ffmpegPath, [
    "-hide_banner", "-loglevel", "error", "-nostdin", ...LOCAL_INPUT_OPTIONS, "-i", path, "-map", "0:v:0",
    "-an", "-sn", "-dn", "-c:v", "rawvideo", "-pix_fmt", "yuv420p", "-threads", "1", "-fps_mode", "passthrough",
    "-f", "hash", "-hash", "sha256", "pipe:1",
  ], signal);
  const actual = /^SHA256=([a-f0-9]{64})\s*$/i.exec(result.trim());
  if (!actual) throw new Error("无法计算实际解码画面摘要。");
  return actual[1]!.toLowerCase();
}
/** Compare actual decoded source-window pictures. A copy/remux with new audio
 * is not a distinct picture. Different pixels are NOT evidence of lip sync. */
export async function verifyManualPicture(review:LanguagePictureReview,plan:RenderPlan,local:ResolveMedia,tools:MediaTools,signal?:AbortSignal){
  const inspect=async(r:LanguagePictureReview["original"])=>{
    const path=await local(r.assetId),probe=await probeMedia(path,tools,signal,{requireUniformVideoDimensions:true});
    const v=probe.video;if(!v||v.startTick!==0||ticksPerFrame(v.frameRate)!==ticksPerFrame(plan.frameRate)||r.sourceInTick%ticksPerFrame(v.frameRate)||r.sourceOutTick%ticksPerFrame(v.frameRate)||r.sourceOutTick>probe.durationTick)throw Error("语种回片必须使用与当前剪辑相同的实际帧率、完整源帧及零起始时间戳。");
    // Coded dimensions alone are insufficient. The production renderer fits
    // display aspect (DAR) and may autorotate; eligibility is deliberately
    // limited to real square pixels without rotation/reflection matrices.
    let frames=0,streams=0;
    await runMedia(tools.ffprobePath,["-v","error",...LOCAL_INPUT_OPTIONS,"-select_streams",String(v.streamIndex),"-show_frames","-show_streams",
      "-show_entries","frame=sample_aspect_ratio:frame_side_data=side_data_type,rotation:stream=sample_aspect_ratio:stream_tags=rotate:stream_side_data=side_data_type,rotation",
      "-of","compact=p=1:nk=0",path],signal,line=>{
      if(/side_data_type=Display Matrix(?:\||$)/i.test(line)||/(?:^|[|:])(?:rotation|rotate)=/i.test(line))throw Error("语种回片不支持显示旋转、翻转或显示矩阵。");
      if(line.startsWith("frame|")){frames++;if(!/(?:^|\|)sample_aspect_ratio=1:1(?:\||$)/.test(line))throw Error("语种回片只支持实际逐帧方形像素（SAR 1:1）。");}
      if(line.startsWith("stream|")){streams++;if(!/(?:^|\|)sample_aspect_ratio=1:1(?:\||$)/.test(line))throw Error("语种回片只支持方形像素视频流（SAR 1:1）。");}
    });
    if(frames!==v.frameCount||streams!==1)throw Error("语种回片实际显示几何依据不完整。");
    return {path,probe,v,range:r};
  };
  // Sequential reads ensure cancellation or a rejection has no sibling
  // FFmpeg process left holding a private staged file during cleanup.
  const original=await inspect(review.original),candidate=await inspect(review.candidate);
  if(original.v.width!==candidate.v.width||original.v.height!==candidate.v.height||review.candidate.sourceInTick!==0||review.candidate.sourceOutTick!==candidate.probe.durationTick)throw Error("语种回片真实尺寸或完整帧数不一致。");
  const hashWindow=async({path,v,range}:Awaited<ReturnType<typeof inspect>>)=>{
    const step=ticksPerFrame(v.frameRate),start=range.sourceInTick/step,end=range.sourceOutTick/step;
    const result=await runMedia(tools.ffmpegPath,["-hide_banner","-loglevel","error","-nostdin",...LOCAL_INPUT_OPTIONS,"-i",path,"-map",`0:${v.streamIndex}`,"-an","-sn","-dn","-vf",`trim=start_frame=${start}:end_frame=${end}`,"-c:v","rawvideo","-pix_fmt","yuv420p","-threads","1","-fps_mode","passthrough","-f","hash","-hash","sha256","pipe:1"],signal);
    const hash=/^SHA256=([a-f0-9]{64})\s*$/i.exec(result.trim())?.[1]?.toLowerCase();
    if(!hash)throw Error("无法核实语种回片的实际解码画面。");return hash;
  };
  const originalDecodedSha256=await hashWindow(original),candidateDecodedSha256=await hashWindow(candidate);
  if(originalDecodedSha256===candidateDecodedSha256)throw Error("回片与原窗口解码画面完全相同；仅换音频不是语种画面回片。");
  return {...review,originalDecodedSha256,candidateDecodedSha256};
}
async function checkVideo(path: string, format: VideoFormat, audioSamples: number | null, tools: MediaTools, signal?: AbortSignal) {
  const probe = await probeMedia(path, tools, signal), v = probe.video;
  if (!v || probe.kind !== "video" || v.startTick !== 0 || v.width !== format.width || v.height !== format.height ||
      v.frameCount !== format.frames || probe.durationTick !== format.totalTicks ||
      ticksPerFrame(v.frameRate) !== ticksPerFrame(format.frameRate) ||
      (audioSamples === null ? !!probe.audio : !probe.audio || probe.audio.sampleRate !== 48000 ||
        probe.audio.channels !== 2 || probe.audio.startTick !== 0 || probe.audio.durationTick !== audioSamples * 5)) {
    throw new Error("交付视频真实帧数、格式或音轨时间不一致。");
  }
}
async function checkPcm(path: string, samples: number, tools: MediaTools, signal?: AbortSignal) {
  const probe = await probeMedia(path, tools, signal);
  if (probe.kind !== "audio" || probe.video || probe.audio?.sampleRate !== 48000 || probe.audio.channels !== 2 ||
      probe.audio.startTick !== 0 || probe.durationTick !== samples * 5) throw new Error("交付 PCM 音轨格式不一致。");
  const streams = JSON.parse(await runMedia(tools.ffprobePath, [
    "-v", "error", ...WAVE_INPUT_OPTIONS, "-show_entries", "stream=codec_name", "-of", "json", path,
  ], signal)) as { streams?: { codec_name?: string }[] };
  if (streams.streams?.length !== 1 || streams.streams[0]?.codec_name !== "pcm_f32le") throw new Error("交付 WAV 不是无损浮点 PCM。");
  let count = 0;
  await runMedia(tools.ffprobePath, [
    "-v", "error", ...WAVE_INPUT_OPTIONS, "-select_streams", "a:0", "-show_frames", "-show_entries", "frame=nb_samples",
    "-of", "compact=p=0:nk=0", path,
  ], signal, line => {
    const match = /(?:^|\|)nb_samples=(\d+)/.exec(line);
    if (match) count += Number(match[1]);
  });
  if (count !== samples) throw new Error("交付 WAV 实际解码样本数不一致。");
}

async function fileInfo(root: string, path: string, signal?: AbortSignal): Promise<FileEvidence> {
  return { path, ...await fingerprint(join(root, path), signal) };
}
async function requireUnchanged(path: string, expected: { sha256: string; byteLength: number }, signal?: AbortSignal) {
  if (!(await lstat(path)).isFile()) throw new Error("交付素材不存在或指向非普通文件。");
  const actual = await fingerprint(path, signal);
  if (actual.sha256 !== expected.sha256 || actual.byteLength !== expected.byteLength) throw new Error("交付素材内容已变化。");
}

/** Canonical baked picture identity excludes only sound ownership. It includes
 * exact source hash/bounds, placement, retime, transition, and quantized V2.
 */
function pictureBasis(plan: RenderPlan, assets: Map<string, { sha256: string }>, overlay?:OverlayPlan):PictureBasisEvidence {
  return { format: videoFormat(plan),cuts:plan.videoSpans.map(v=>({
    trackId:v.trackId,clipId:v.clipId,assetId:v.assetId,sha256:assets.get(v.assetId)!.sha256,
    ...(v.originClipId?{originClipId:v.originClipId}:{}),...(v.shotId?{shotId:v.shotId}:{}),...(v.takeId?{takeId:v.takeId}:{}),
    sourceInTick:v.sourceInTick,sourceOutTick:v.sourceOutTick,timelineStartTick:v.timelineStartTick,timelineEndTick:v.timelineEndTick,
    outputStartFrame:v.outputStartFrame,outputFrames:v.outputFrames,
    ...(v.retime?{retime:{...v.retime}}:{}),...(v.transitionIn?{transitionIn:{...v.transitionIn}}:{}),
  })),transitions:plan.transitions.map(t=>({...t})),overlays:overlay?.clips.map(clip=>structuredClone(clip))??[] };
}
async function muxLanguage(picturePath:string, pcmPath:string, outputPath:string, tools:MediaTools, signal?:AbortSignal):Promise<void>{
  await runMedia(tools.ffmpegPath,[
    "-hide_banner","-nostdin","-loglevel","error","-n",...LOCAL_INPUT_OPTIONS,"-i",picturePath,
    ...WAVE_INPUT_OPTIONS,"-i",pcmPath,"-map","0:v:0","-map","1:a:0","-c:v","copy",
    "-c:a","aac","-ar","48000","-ac","2","-b:a","192k","-video_track_timescale","240000","-movie_timescale","240000",
    "-movflags","+faststart","-f","mp4",outputPath,
  ],signal);
}

/** A manifest is last publication marker. Never expose adopted user source paths. */
export async function exportDeliveryBundle(requestValue: DeliveryBundleRequest, resolveAsset: ResolveMedia,
  outputDirectory: string, tools: MediaTools, signal?: AbortSignal): Promise<DeliveryBundleManifest> {
  const request = structuredClone(requestValue);
  validateRequest(request);
  const output = resolve(outputDirectory);
  try { await lstat(output); throw new Error("交付目录已存在。"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  checkAbort(signal);
  const staging = await mkdtemp(join(dirname(output), ".aivora-bundle-"));
  const filesRoot = join(staging, "package");
  const ownedFiles: string[] = [], ownedDirs: string[] = [];
  try {
    await mkdir(filesRoot);
    const inventory = new Map(request.assets.map(asset => [asset.id, asset]));
    const requestedIds = [...new Set(request.variants.flatMap(v => [
      ...[...v.plan.videoSpans, ...v.plan.audioSpans, ...(v.overlay?.clips??[])].map(span => span.assetId),
      ...v.plan.videoSpans.flatMap(s=>s.lockedSource?[s.lockedSource.assetId]:[]),
      ...(v.manualPictureReviews??[]).map(review=>review.original.assetId)]))];
    const sources = new Map<string, SourceEvidence & { path:string; copy:string; kind:"video"|"audio"|"image"; durationTick:number }>();
    // Capture exact approved source bytes before any long rendering.
    for (const [index, assetId] of requestedIds.entries()) {
      checkAbort(signal);
      const path = await realpath(resolve(await resolveAsset(assetId)));
      const expected = inventory.get(assetId)!;
      await requireUnchanged(path, expected, signal);
      const copy = join(staging, "source-" + ordinal(index));
      await copyFile(path, copy, constants.COPYFILE_EXCL);
      await requireUnchanged(copy, expected, signal);
      const probe = await probeMedia(copy, tools, signal);
      sources.set(assetId, { id: assetId, path, copy, sha256: expected.sha256, byteLength: expected.byteLength,
        kind: probe.kind, durationTick: probe.durationTick,
        ...(probe.video ? {video:{frameRate:probe.video.frameRate,frameCount:probe.video.frameCount}} : {}) });
    }
    const local: ResolveMedia = id => {
      const source = sources.get(id);
      if (!source) throw new Error("交付没有此已核验素材。");
      return source.copy;
    };
    const pictures: PictureEvidence[] = [];
    const variants: LanguageEvidence[] = [];
    for (const [index, v] of request.variants.entries()) {
      checkAbort(signal);
      const plan = v.plan, format = videoFormat(plan);
      const manualPictureReviews:NonNullable<LanguageEvidence["manualPictureReviews"]>=[];
      for(const review of v.manualPictureReviews??[])manualPictureReviews.push(await verifyManualPicture(review,plan,local,tools,signal));
      const subtitle = compileSubtitles(v.subtitles, plan);
      const lost=subtitle.issues.filter(i=>i.code==="missing-anchor"||i.code==="trimmed-cue");
      if(lost.length)throw Error(`${v.language} 字幕源句缺失或被裁短，请复核 ${lost.map(i=>i.lineId).join("、")}`);
      const srt = exportSrt(subtitle), ass = exportAss(subtitle, { width: plan.width, height: plan.height });
      // Only claim selected voice placements when the actual finalized timeline contains them.
      const voices = compileVoiceTracks(v.subtitles, plan, [...sources.values()]);
      const expectedVoices = voices.flatMap(t => t.clips.map(clip => ({ ...clip, trackId: t.id })));
      for (const clip of expectedVoices) {
        const matches = plan.audioSpans.filter(span => span.trackId === clip.trackId && span.clipId === clip.id &&
          span.assetId === clip.assetId && span.sourceInTick === clip.sourceInTick && span.sourceOutTick === clip.sourceOutTick &&
          span.timelineStartTick === clip.timelineStartTick && span.timelineEndTick === clip.timelineStartTick + clip.sourceOutTick - clip.sourceInTick &&
          span.role === "dialogue");
        if (matches.length !== 1) throw new Error("当前语种配音素材未按已确认的字幕配音区间进入最终时间线。");
      }
      if (plan.audioSpans.some(span => span.trackId.startsWith("subtitle-voice:") &&
        !expectedVoices.some(clip => clip.trackId === span.trackId && clip.id === span.clipId && clip.assetId === span.assetId))) {
        throw new Error("时间线仍含不属于当前语种的字幕配音轨。");
      }
      const prefix = "variant-" + ordinal(index) + "/";
      await mkdir(join(filesRoot, prefix));
      await writeFile(join(filesRoot, prefix + "subtitles.srt"), srt, { flag: "wx" });
      await writeFile(join(filesRoot, prefix + "subtitles.ass"), ass, { flag: "wx" });
      const mp4Path = join(filesRoot, prefix + "film.mp4");
      const pcmPath = join(filesRoot, prefix + "mix.wav");
      // Sidecars are never burned into the shared picture. Each language
      // has its own exact, unnormalized audio mix and receives AAC once.
      await renderPcm(plan, local, pcmPath, tools, signal);
      const basis=pictureBasis(plan,sources,v.overlay),pictureBasisDigest=digest(basis);
      let picture=pictures.find(p=>p.basisDigest===pictureBasisDigest);
      let decodedPictureSha256:string;
      if(!picture){
        await exportMp4(plan,local,mp4Path,tools,signal,{...(v.overlay?{overlay:v.overlay}:{})});
        decodedPictureSha256=await decodedPictureHash(mp4Path,tools,signal);
        const id="picture-"+ordinal(pictures.length),name=id+".mp4",path=join(filesRoot,name);
        await runMedia(tools.ffmpegPath,[
          "-hide_banner","-loglevel","error","-nostdin","-n",...LOCAL_INPUT_OPTIONS,"-i",mp4Path,
          "-map","0:v:0","-c:v","copy","-an","-sn","-dn","-video_track_timescale","240000",
          "-movie_timescale","240000","-movflags","+faststart","-f","mp4",path,
        ],signal);
        await checkVideo(path,format,null,tools,signal);
        if(await decodedPictureHash(path,tools,signal)!==decodedPictureSha256)throw new Error("独立画面母版与实际交付画面不一致。");
        picture={id,basisDigest:pictureBasisDigest,decodedPictureSha256,format,basis,videoOnly:await fileInfo(filesRoot,name,signal)};
        pictures.push(picture);
      }else{
        // Reuse exactly the verified picture packets, rather than re-encoding
        // the picture for each language and merely hoping hashes coincide.
        await muxLanguage(join(filesRoot,picture.videoOnly.path),pcmPath,mp4Path,tools,signal);
        decodedPictureSha256=await decodedPictureHash(mp4Path,tools,signal);
        if(decodedPictureSha256!==picture.decodedPictureSha256)throw new Error("复用画面与实际解码母版不一致。");
      }
      await checkVideo(mp4Path,format,plan.totalAudioSamples48k,tools,signal);
      const independentTracks: LanguageEvidence["independentTracks"] = [];
      const ids = [...new Set(plan.audioSpans.map(span => span.trackId))];
      for (const [trackIndex, trackId] of ids.entries()) {
        const name = prefix + "track-" + ordinal(trackIndex) + ".wav";
        await renderIndependentStem(plan, trackId, local, join(filesRoot, name), tools, signal);
        independentTracks.push({ trackId, spans: plan.audioSpans.filter(s => s.trackId === trackId).map(({ trackId: _track, ...span }) => span),
          wav: await fileInfo(filesRoot, name, signal) });
      }
      const nativeAudio = plan.videoSpans.map(v=>originalSpan(v)).flatMap(vs => vs.nativeAudio ? [{
        clipId: vs.clipId, assetId: vs.assetId, sourceInTick: vs.sourceInTick, sourceOutTick: vs.sourceOutTick,
        ...(vs.lockedSource?{lockedSource:vs.lockedSource}:{}),
        timelineStartTick: vs.timelineStartTick, timelineEndTick: vs.timelineEndTick, ...vs.nativeAudio,
      }] : []);
      const dialogueDucking = compileDialogueDucking(plan);
      variants.push({
        language: v.language, planDigest: digest(plan), subtitleDigest: digest(v.subtitles), pictureId: picture.id,
        pictureBasisDigest, decodedPictureSha256, format, samples48k: plan.totalAudioSamples48k,
        audioMode: plan.audioMode, nativeAudio, cleanME: false, ...(dialogueDucking ? { dialogueDucking: { ...dialogueDucking, ranges: dialogueDucking.ranges.map(range=>({...range})) } } : {}), subtitleCueCount: subtitle.cues.length,
        subtitleWarnings: subtitle.issues.filter(i => i.severity === "warning").map(({ code, lineId, message }) => ({ code, lineId, message })),
        voiceEvidence: { declaredLines: expectedVoices.length, verifiedPlacements: expectedVoices.length, spokenContentVerified: false },
        independentTracks,...(manualPictureReviews.length?{manualPictureReviews}:{}), mp4: await fileInfo(filesRoot, prefix + "film.mp4", signal),
        pcmMix: await fileInfo(filesRoot, prefix + "mix.wav", signal), srt: await fileInfo(filesRoot, prefix + "subtitles.srt", signal),
        ass: await fileInfo(filesRoot, prefix + "subtitles.ass", signal),
      });
    }
    for (const source of sources.values()) {
      await requireUnchanged(source.path,source,signal);
      await requireUnchanged(await realpath(resolve(await resolveAsset(source.id))),source,signal);
    }
    const body: BundleBody = {
      schema: "aivora-multilingual-delivery-v2", projectId: request.projectId, episodeId: request.episodeId,
      revision: request.revision, snapshotDigest: digest(request),
      sources: [...sources.values()].map(({ id,sha256,byteLength,kind,durationTick,video }) => ({ id,sha256,byteLength,kind,durationTick,...(video?{video}:{}) })),
      pictures, variants, nativeAudioPolicy: "declared-ownership-no-source-separation",
      picturePolicy: "decoded-yuv420p-sha256-plus-baked-picture-basis",
      deliveryPolicy: "unburned-subtitle-sidecars-unmodified-mix", receivingClient: "not-tested",
    };
    const manifest = validateManifest({ ...body, manifestDigest: digest(body) });
    const entries = manifestFiles(manifest);
    await writeFile(join(filesRoot, "manifest.json"), JSON.stringify(manifest, null, 2), { flag: "wx" });
    // Private stage verified using the same portable verification as a later moved package.
    await verifyDeliveryBundle(filesRoot, tools, signal, manifest.manifestDigest);
    checkAbort(signal);
    await mkdir(output);
    ownedDirs.push(output);
    for (const [i] of variants.entries()) {
      const directory = join(output, "variant-" + ordinal(i));
      await mkdir(directory); ownedDirs.push(directory);
    }
    for (const entry of entries) {
      checkAbort(signal);
      const source = join(filesRoot, entry.path), target = join(output, entry.path);
      await flushFile(source);
      await link(source, target); // no clobber; same filesystem, fail explicitly if unsupported
      ownedFiles.push(target);
    }
    await flushFile(join(filesRoot, "manifest.json"));
    checkAbort(signal);
    await link(join(filesRoot, "manifest.json"), join(output, "manifest.json"));
    return manifest; // manifest link is commit point
  } catch (error) {
    for (const path of ownedFiles.reverse()) await unlink(path).catch(() => undefined);
    for (const path of ownedDirs.reverse()) await rmdir(path).catch(() => undefined);
    throw error;
  } finally { await rm(staging, { recursive: true, force: true }); }
}

function manifestFiles(manifest: DeliveryBundleManifest): FileEvidence[] {
  return [...manifest.pictures.map(p => p.videoOnly), ...manifest.variants.flatMap(v =>
    [v.mp4, v.pcmMix, v.srt, v.ass, ...v.independentTracks.map(t => t.wav)])];
}
async function verifyFile(root: string, entry: FileEvidence, signal?: AbortSignal) {
  // validateManifest already restricts every relative name to a fixed generated value.
  if (dirname(entry.path) !== "." && !(await lstat(join(root, dirname(entry.path)))).isDirectory()) {
    throw new Error("交付包目录不存在或为链接。");
  }
  const path = join(root, entry.path);
  await requireUnchanged(path, entry, signal);
  return path;
}

export async function verifyDeliveryBundle(directory: string, tools: MediaTools, signal?: AbortSignal,
  expectedDigest?: string): Promise<DeliveryBundleManifest> {
  checkAbort(signal);
  const root = await realpath(resolve(directory));
  const manifestPath = join(root, "manifest.json");
  const info = await lstat(manifestPath);
  if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error("交付包缺少有效清单。");
  const manifest = validateManifest(JSON.parse(await readFile(manifestPath, { encoding: "utf8", signal })));
  if (expectedDigest && manifest.manifestDigest !== expectedDigest) throw new Error("交付包与已核准清单不一致。");
  for (const p of manifest.pictures) {
    const path = await verifyFile(root, p.videoOnly, signal);
    await checkVideo(path, p.format, null, tools, signal);
    if (await decodedPictureHash(path, tools, signal) !== p.decodedPictureSha256) throw new Error("画面母版解码摘要不一致。");
  }
  for (const v of manifest.variants) {
    const mp4 = await verifyFile(root, v.mp4, signal);
    await checkVideo(mp4, v.format, v.samples48k, tools, signal);
    if (await decodedPictureHash(mp4, tools, signal) !== v.decodedPictureSha256) throw new Error("交付语种实际画面摘要不一致。");
    await checkPcm(await verifyFile(root, v.pcmMix, signal), v.samples48k, tools, signal);
    for (const track of v.independentTracks) await checkPcm(await verifyFile(root, track.wav, signal), v.samples48k, tools, signal);
    const srt = parseSrt(await readFile(await verifyFile(root, v.srt, signal), { encoding: "utf8", signal }));
    const ass = parseAss(await readFile(await verifyFile(root, v.ass, signal), { encoding: "utf8", signal }));
    if (srt.length !== v.subtitleCueCount || ass.length !== v.subtitleCueCount ||
        srt.some((line, i) => line.text !== ass[i]?.text)) throw new Error("交付字幕语种内容或数量不一致。");
  }
  checkAbort(signal);
  return manifest;
}
