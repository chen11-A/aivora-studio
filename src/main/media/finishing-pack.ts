import { clipSubtitles } from "./clip-subtitles";
import { publishFinishingPack } from "./finishing-pack-publish";
import { deliverySelectionIssue } from "../../shared/delivery-selection";
import { exportVisualReviewProblem } from "./export-visual-review-gate";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { renderSeamSfxBusWav, renderSegmentedBgmBusWav } from "./bgm-sfx-composer";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { BASE_FFMPEG, probeMedia, renderShotSegment, VIDEO_ENC } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { resolveBundledFontInfo } from "./font-locator";
import { resolveConfinedMediaPath } from "./media-protocol";
import { validateNativeDialogueSources } from "./native-dialogue-gate";
import { buildFcpxml110, buildOtioTimelineJson, type NleClipEvent } from "./nle-exporters";
import { buildEpisodeOverlayAssEvents } from "./overlay-ass";
import { renderActionSfxBusWav, renderAmbienceStemWav } from "./soundscape-composer";
import { resolveEffectiveAudioDurationSec } from "./stream-duration";
import { generateSubtitles } from "./subtitles";

export type FinishingPackFps = "30/1" | "24000/1001";

export type FinishingPackResult = {
  ok: boolean;
  packDir: string;
  mediaFiles: string[];
  stemFiles: {
    dialogue: string;
    ambience: string;
    sfx: string;
    bgm: string;
  };
  srtPath: string;
  assPath: string;
  edlPath: string;
  fcpxmlPath: string;
  otioPath: string;
  timelineJsonPath: string;
  timebaseDocPath: string;
  checksumsPath: string;
  licensesPath: string;
  message: string;
};

function sha256File(filePath: string): string {
  return sha256FileSyncChunked(filePath);
}

function secondsToSmpte(sec: number, fpsNum: number): string {
  const totalFrames = Math.max(0, Math.round(sec * fpsNum));
  const ff = totalFrames % fpsNum;
  const totalSecs = Math.floor(totalFrames / fpsNum);
  const ss = totalSecs % 60;
  const mm = Math.floor(totalSecs / 60) % 60;
  const hh = Math.floor(totalSecs / 3600);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`;
}

async function generateSilentWav(ffmpegPath: string, durationSec: number, outPath: string): Promise<void> {
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-t", Math.max(0.5, durationSec).toFixed(2), "-i", "anullsrc=r=48000:cl=stereo",
    "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", outPath,
  ]);
}

async function applyDipToBlackFadesIfNeeded(input: {
  ffmpegPath: string;
  srcPath: string;
  dstPath: string;
  durationSec: number;
  fadeInSec: number;
  fadeOutSec: number;
}): Promise<void> {
  const vfParts: string[] = [];
  if (input.fadeInSec > 0.02) {
    vfParts.push(`fade=t=in:st=0:d=${input.fadeInSec.toFixed(3)}:color=black`);
  }
  if (input.fadeOutSec > 0.02) {
    const outStart = Math.max(0, input.durationSec - input.fadeOutSec);
    vfParts.push(`fade=t=out:st=${outStart.toFixed(3)}:d=${input.fadeOutSec.toFixed(3)}:color=black`);
  }
  if (vfParts.length === 0) {
    copyFileSync(input.srcPath, input.dstPath);
    return;
  }
  await runMediaBinary(input.ffmpegPath, [
    ...BASE_FFMPEG,
    "-i", input.srcPath,
    "-vf", vfParts.join(","),
    ...VIDEO_ENC,
    "-c:a", "copy",
    input.dstPath,
  ]);
}

/**
 * F18 + v2.4: Exports a WYSIWYG, relinkable Standard Finishing Pack for Final Cut Pro / DaVinci Resolve / Premiere:
 * - Shares `buildFinalizedEpisodeTimelinePlan` with formal MP4 export (1:1 transition-realigned timing!).
 * - `media/SHOT_XXX.mp4`: conformed BT.709 clips rendered/reused via `renderShotSegment` (speed, freeze tail,
 *   reframe, impact FX, and color grade baked identically to the exported MP4, with full dissolve handles).
 * - `audio_stems/`: 4 separate 48kHz PCM WAV stems (01_dialogue aligned to finalized dissolve timeline +
 *   speech slice windows, real 02_ambience, real 03_sfx [seam+action], 04_bgm).
 * - `subtitles.srt` + `subtitles.ass` (karaoke + 2D vector overlays, transition-realigned).
 * - `timeline.fcpxml` (Apple FCPXML 1.10 `<media-rep>` + `<transition>`), `timeline.otio` (`Transition.1`),
 *   `timeline.edl`, `timeline.json`, `TIMEBASE.md`, `CHECKSUMS.sha256`, `LICENSES.md`.
 */
export type FinishingPackInput = {
  projects?: import("../storage/project-store").ProjectStore;
  workspace: ProjectWorkspace;
  projectDir: string;
  episodeId: string;
  targetDir: string;
  fps?: FinishingPackFps;
};

export async function exportStandardFinishingPack(input: FinishingPackInput): Promise<FinishingPackResult> {
  for (const shot of input.workspace.shots.filter(s => s.episodeId === input.episodeId)) {
    const issue = deliverySelectionIssue(input.workspace, shot, true);
    if (issue) throw new Error(shot.title + " · " + issue);
  }
  const problem = input.projects
    ? input.projects.withProjectDb(input.workspace.project.id, db =>
        exportVisualReviewProblem(input.workspace, input.projectDir, input.episodeId, { db, requireExplicitTimedReviews: false }))
    : exportVisualReviewProblem(input.workspace, input.projectDir, input.episodeId, { requireExplicitTimedReviews: false });
  if (problem) throw new Error(problem);
  return input.projects
    ? publishFinishingPack(input, input.projects, stage => renderPack(input, stage))
    : renderPack(input, path.resolve(input.targetDir));
}

async function renderPack(input: FinishingPackInput, packDir: string): Promise<FinishingPackResult> {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) throw new Error(ff.message);
  const ffmpeg = ff.ffmpegPath;
  const ffprobe = ff.ffprobePath;
  const fps: FinishingPackFps = input.fps ?? "30/1";
  const fpsInt = fps === "24000/1001" ? 24 : 30;
  const episode = input.workspace.episodes.find((e) => e.id === input.episodeId);
  if (!episode) throw new Error("找不到指定分集");

  const plan = await buildFinalizedEpisodeTimelinePlan({
    workspace: input.workspace,
    projectDir: input.projectDir,
    episodeId: input.episodeId,
    ffprobePath: ffprobe,
  });
  if (plan.shots.length === 0) throw new Error("当前分集尚无镜头，无法导出精剪素材包");

  // A selected dub may remain available for later switching. It cannot stand in for lost source audio.
  const nativeFailure = await validateNativeDialogueSources({
    shots: plan.shots.filter(({ shot }) => shot.audioMode === "native_dialogue").map((item) => ({
      shot: item.shot, take: item.confirmedTake, speechTake: null,
    })),
    projectDir: input.projectDir, ffmpegPath: ffmpeg, ffprobePath: ffprobe,
  });
  if (nativeFailure) throw new Error(nativeFailure);
  const epShots = plan.shots.map((p) => p.shot);
  const mediaDir = path.join(packDir, "media");
  const stemsDir = path.join(packDir, "audio_stems");
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(stemsDir, { recursive: true });

  const mediaFiles: string[] = [];
  const clipTracks: { shotId: string; file: string; originMs: number; endExclusiveMs: number; cueCount: number }[] = [];
  const edlLines: string[] = [
    `TITLE: ${input.workspace.project.name} - ${episode.title}`,
    `FCM: NON-DROP FRAME`,
    "",
  ];
  const timelineEvents: Array<Record<string, unknown>> = [];
  const nleEvents: NleClipEvent[] = [];
  const dialoguePlacements: Array<{
    path: string;
    speechOffsetSec: number;
    maxPlaySec: number;
    recordStartSec: number;
  }> = [];

  const segScratchDir = mkdtempSync(path.join(tmpdir(), "aivora-finishing-seg-"));
  try {
    for (let i = 0; i < plan.shots.length; i += 1) {
      const item = plan.shots[i]!;
      const { shot, win } = item;
      const dur = item.renderDurationSec;
      const visual = item.confirmedTake;
      const speechTake = shot.audioMode === "native_dialogue" ? null : item.speechTake;
      const evNum = String(item.index).padStart(3, "0");
      let relinkFileName = "";

      if (visual) {
        const segName = await renderShotSegment({
          dir: segScratchDir,
          index: i,
          shot,
          take: visual,
          speechTake,
          projectDir: input.projectDir,
          aspectRatio: input.workspace.project.aspectRatio,
          ffmpegPath: ffmpeg,
          ffprobePath: ffprobe,
          overrideDurationSec: dur,
          colorGradePreset: item.effectiveColorGrade,
        });
        relinkFileName = `SHOT_${evNum}.mp4`;
        const prevTr = i > 0 ? plan.shots[i - 1]!.outgoingTransition : null;
        const fadeInDip = prevTr?.type === "dip_to_black" ? prevTr.durationSec / 2 : 0;
        const fadeOutDip =
          item.outgoingTransition?.type === "dip_to_black" ? item.outgoingTransition.durationSec / 2 : 0;
        await applyDipToBlackFadesIfNeeded({
          ffmpegPath: ffmpeg,
          srcPath: path.join(segScratchDir, segName),
          dstPath: path.join(mediaDir, relinkFileName),
          durationSec: dur,
          fadeInSec: fadeInDip,
          fadeOutSec: fadeOutDip,
        });
        mediaFiles.push(`media/${relinkFileName}`);
        const { srt, ...timing } = clipSubtitles(plan.cues, item.recordStartSec, dur, plan.totalDurationSec,
          input.workspace.project.aspectRatio === "9:16");
        const file = `media/SHOT_${evNum}.srt`;
        writeFileSync(path.join(packDir, file), srt, "utf8");
        clipTracks.push({ shotId: shot.id, file, ...timing });
      }

      if (shot.audioMode === "native_dialogue" && shot.dialogue.trim()) {
        // Use the conformed clip: its trim, rate and any preserved original have already been applied.
        if (!relinkFileName) throw new Error(`镜头「${shot.title}」没有可用于交付原声的定稿切片。`);
        dialoguePlacements.push({
          path: path.join(mediaDir, relinkFileName), speechOffsetSec: 0, maxPlaySec: dur, recordStartSec: item.recordStartSec,
        });
      } else if (speechTake) {
        const speechAbs = resolveConfinedMediaPath(input.projectDir, speechTake.mediaPath);
        if (speechAbs && existsSync(speechAbs)) {
          const speechOffsetSec = Math.max(0, Number(shot.speechOffsetSec ?? 0) || 0);
          let rawSpeechDur =
            speechTake.durationSec && Number.isFinite(speechTake.durationSec)
              ? speechTake.durationSec
              : null;
          try {
            const info = await probeMedia(speechAbs, ffprobe);
            const probed = resolveEffectiveAudioDurationSec(info);
            if (probed !== null && probed > 0) rawSpeechDur = probed;
          } catch {
            // Keep metadata fallback
          }
          const trimEnd =
            shot.speechTrimEndSec !== null && shot.speechTrimEndSec !== undefined
              ? Math.max(0, Number(shot.speechTrimEndSec))
              : null;
          const capEnd =
            trimEnd !== null && rawSpeechDur !== null
              ? Math.min(trimEnd, rawSpeechDur)
              : (trimEnd ?? rawSpeechDur);
          const availSpeech =
            capEnd !== null ? Math.max(0, Number((capEnd - speechOffsetSec).toFixed(3))) : dur;
          const maxPlaySec = Number(Math.min(dur, availSpeech).toFixed(3));
          if (maxPlaySec > 0.02) {
            dialoguePlacements.push({
              path: speechAbs,
              speechOffsetSec,
              maxPlaySec,
              recordStartSec: item.recordStartSec,
            });
          }
        }
      }

      const prevOverlap = i > 0 ? (plan.perSeamReductionSec[i - 1] ?? 0) : 0;
      const nextOverlap = i < plan.perSeamReductionSec.length ? (plan.perSeamReductionSec[i] ?? 0) : 0;
      const spineStart = Number((item.recordStartSec + prevOverlap / 2).toFixed(3));
      const spineEnd = Number((item.recordEndSec - nextOverlap / 2).toFixed(3));
      const recIn = secondsToSmpte(spineStart, fpsInt);
      const recOut = secondsToSmpte(Math.max(spineStart + 0.05, spineEnd), fpsInt);
      const srcIn = secondsToSmpte(prevOverlap / 2, fpsInt);
      const srcOut = secondsToSmpte(Math.max(prevOverlap / 2 + 0.05, dur - nextOverlap / 2), fpsInt);
      edlLines.push(`${evNum}  AX       V     C        ${srcIn} ${srcOut} ${recIn} ${recOut}`);
      if (relinkFileName) edlLines.push(`* FROM CLIP NAME: ${relinkFileName}`);
      edlLines.push(
        `* COMMENT: ${shot.title}${item.outgoingTransition ? ` [${item.outgoingTransition.type} ${item.outgoingTransition.durationSec}s]` : ""}`,
      );

      const mediaRelPath = relinkFileName ? `media/${relinkFileName}` : `media/SHOT_${evNum}.mp4`;
      nleEvents.push({
        index: item.index,
        shotId: shot.id,
        title: shot.title,
        mediaRelPath,
        sourceInSec: 0,
        sourceOutSec: dur,
        recordInSec: item.recordStartSec,
        recordOutSec: item.recordEndSec,
        durationSec: dur,
        playbackRate: win.playbackRate,
        freezeTailSec: win.freezeTailSec,
        impactFx: shot.impactFx ?? "none",
        colorGrade: item.effectiveColorGrade,
        subtitle: shot.subtitle,
        overlayTitle: shot.overlayCard?.title,
        conformedMedia: true,
        outgoingTransition: item.outgoingTransition,
      });
      timelineEvents.push({
        index: item.index,
        shotId: shot.id,
        title: shot.title,
        relinkMediaPath: relinkFileName ? `media/${relinkFileName}` : null,
        conformedMedia: true,
        sourceInSec: win.trimInSec,
        sourceOutSec: Number((win.trimInSec + win.sourceDurationSec).toFixed(3)),
        recordInSec: item.recordStartSec,
        recordOutSec: item.recordEndSec,
        durationSec: dur,
        outgoingTransition: item.outgoingTransition,
        playbackRate: win.playbackRate,
        freezeTailSec: win.freezeTailSec,
        impactFx: shot.impactFx ?? "none",
        colorGrade: item.effectiveColorGrade,
        reframe: shot.reframe ?? null,
        cameraMove: shot.cameraMove,
        speaker: shot.speaker,
        subtitle: shot.subtitle,
      });
    }
  } finally {
    if (existsSync(segScratchDir)) rmSync(segScratchDir, { recursive: true, force: true });
  }

  const dialogueWav = path.join(stemsDir, "01_dialogue.wav");
  const ambienceWav = path.join(stemsDir, "02_ambience.wav");
  const sfxWav = path.join(stemsDir, "03_sfx.wav");
  const bgmWav = path.join(stemsDir, "04_bgm.wav");
  const totalDur = Math.max(0.5, plan.totalDurationSec);
  const runMedia = (bin: string, args: string[], opts?: { cwd?: string }) => runMediaBinary(bin, args, opts);

  // 1. Dialogue stem aligned to finalized dissolve timeline + speech slice windows
  if (dialoguePlacements.length === 0) {
    await generateSilentWav(ffmpeg, totalDur, dialogueWav);
  } else {
    const dlgArgs: string[] = [...BASE_FFMPEG];
    const dlgFilterParts: string[] = [];
    for (let i = 0; i < dialoguePlacements.length; i += 1) {
      const p = dialoguePlacements[i]!;
      if (p.speechOffsetSec > 0.005) dlgArgs.push("-ss", p.speechOffsetSec.toFixed(3));
      dlgArgs.push("-t", p.maxPlaySec.toFixed(3), "-i", p.path);
      const delayMs = Math.max(0, Math.round(p.recordStartSec * 1000));
      const delayPart = delayMs > 0 ? `,adelay=${delayMs}|${delayMs}` : "";
      dlgFilterParts.push(
        `[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${p.maxPlaySec.toFixed(3)},asetpts=PTS-STARTPTS${delayPart}[d${i}]`,
      );
    }
    const dlgMix =
      dialoguePlacements.length === 1
        ? `[d0]apad=whole_dur=${totalDur.toFixed(3)},atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[dout]`
        : `${dialoguePlacements.map((_, i) => `[d${i}]`).join("")}amix=inputs=${dialoguePlacements.length}:duration=longest:dropout_transition=0:normalize=0,apad=whole_dur=${totalDur.toFixed(3)},atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[dout]`;
    dlgArgs.push("-filter_complex", `${dlgFilterParts.join(";")};${dlgMix}`, "-map", "[dout]", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", dialogueWav);
    await runMediaBinary(ffmpeg, dlgArgs);
  }

  // 2. Real Ambience stem (transition-realigned totalDur)
  const ambStem = await renderAmbienceStemWav({
    ambiencePreset: episode.ambiencePreset, ambienceVolumeDb: episode.ambienceVolumeDb,
    totalDurationSec: totalDur, outWavPath: ambienceWav, ffmpegPath: ffmpeg, run: runMedia,
  });
  if (!ambStem.hasAmbience) await generateSilentWav(ffmpeg, totalDur, ambienceWav);

  // 3. Real SFX stem (seam SFX + v2.3 in-shot action SFX cues aligned to plan.shotWindows)
  const seamTmpWav = path.join(stemsDir, ".seam_sfx_tmp.wav");
  const actionTmpWav = path.join(stemsDir, ".action_sfx_tmp.wav");
  try {
    const seamStem = await renderSeamSfxBusWav({
      epShots, shotWindows: plan.shotWindows, totalDurationSec: totalDur, outWavPath: seamTmpWav, ffmpegPath: ffmpeg, run: runMedia,
    });
    const actionStem = await renderActionSfxBusWav({
      epShots, shotWindows: plan.shotWindows, totalDurationSec: totalDur, outWavPath: actionTmpWav, ffmpegPath: ffmpeg, run: runMedia,
    });
    if (seamStem.hasSfx && actionStem.hasActionSfx) {
      await runMediaBinary(ffmpeg, [
        ...BASE_FFMPEG, "-i", seamTmpWav, "-i", actionTmpWav, "-filter_complex",
        `[0:a:0][1:a:0]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[sfxout]`,
        "-map", "[sfxout]", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", sfxWav,
      ]);
    } else if (seamStem.hasSfx) copyFileSync(seamTmpWav, sfxWav);
    else if (actionStem.hasActionSfx) copyFileSync(actionTmpWav, sfxWav);
    else await generateSilentWav(ffmpeg, totalDur, sfxWav);
  } finally {
    if (existsSync(seamTmpWav)) rmSync(seamTmpWav, { force: true });
    if (existsSync(actionTmpWav)) rmSync(actionTmpWav, { force: true });
  }

  // 4. BGM stem (aligned to plan.shotWindows & plan.dialogueIntervals)
  const bgmStem = await renderSegmentedBgmBusWav({
    workspace: input.workspace, projectDir: input.projectDir, episodeId: input.episodeId,
    epShots, shotWindows: plan.shotWindows, duckWindows: plan.dialogueIntervals, totalDurationSec: totalDur,
    outWavPath: bgmWav, ffmpegPath: ffmpeg, ffprobePath: ffprobe, run: runMedia,
  });
  if (!bgmStem.hasBgm) await generateSilentWav(ffmpeg, totalDur, bgmWav);

  // Subtitles SRT + ASS (transition-realigned karaoke + 2D vector overlays)
  const fontInfo = resolveBundledFontInfo();
  const overlayEvents = buildEpisodeOverlayAssEvents({
    epShots, shotWindows: plan.shotWindows, aspectRatio: input.workspace.project.aspectRatio, fontFamily: fontInfo.fontFamily,
  });
  const subs = generateSubtitles(plan.cues, {
    aspectRatio: input.workspace.project.aspectRatio, style: input.workspace.project.subtitleStyle,
    fontFamily: fontInfo.fontFamily, extraAssEvents: overlayEvents,
  });
  const srtPath = path.join(packDir, "subtitles.srt");
  const assPath = path.join(packDir, "subtitles.ass");
  writeFileSync(srtPath, subs.srt, "utf8");
  writeFileSync(assPath, subs.ass, "utf8");

  // Rational-fps EDL, FCPXML 1.10 (<media-rep> + <transition>), OTIO Timeline.1 (Transition.1) & JSON
  const edlPath = path.join(packDir, "timeline.edl");
  writeFileSync(edlPath, edlLines.join("\n") + "\n", "utf8");
  const stemRel = {
    dialogue: "audio_stems/01_dialogue.wav",
    ambience: "audio_stems/02_ambience.wav",
    sfx: "audio_stems/03_sfx.wav",
    bgm: "audio_stems/04_bgm.wav",
  };
  const nleInput = {
    projectName: input.workspace.project.name, episodeTitle: episode.title,
    aspectRatio: input.workspace.project.aspectRatio, fps, totalDurationSec: totalDur,
    packDir: path.resolve(input.targetDir), events: nleEvents, stems: stemRel,
  };
  const fcpxmlPath = path.join(packDir, "timeline.fcpxml");
  const otioPath = path.join(packDir, "timeline.otio");
  const timelineJsonPath = path.join(packDir, "timeline.json");
  writeFileSync(fcpxmlPath, buildFcpxml110(nleInput), "utf8");
  writeFileSync(otioPath, buildOtioTimelineJson(nleInput), "utf8");
  writeFileSync(
    timelineJsonPath,
    JSON.stringify({
      schemaVersion: "aivora-finishing-pack/2.4", projectName: input.workspace.project.name,
      episodeId: episode.id, episodeTitle: episode.title, aspectRatio: input.workspace.project.aspectRatio,
      rationalFps: fps, audioSampleRateHz: 48000, audioChannels: 2, conformedMedia: true,
      totalDurationSec: totalDur, totalTransitionReductionSec: plan.totalReductionSec, stems: stemRel,
      clipTracks, subtitlesSrt: "subtitles.srt", subtitlesAss: "subtitles.ass", edl: "timeline.edl",
      fcpxml: "timeline.fcpxml", otio: "timeline.otio", events: timelineEvents,
    }, null, 2),
    "utf8",
  );

  const timebaseDocPath = path.join(packDir, "TIMEBASE.md");
  writeFileSync(timebaseDocPath, [
    `# AIVORA Studio 标准精剪素材包时间基说明（v2.4）`, ``,
    `- 作品：${input.workspace.project.name} · ${episode.title}`,
    `- 画幅：${input.workspace.project.aspectRatio}（BT.709 SDR）`,
    `- 有理数帧率：\`${fps}\`（SMPTE Non-Drop Frame），与成片 MP4 共用同一份定稿时间轴（含叠化重叠对齐，总时长 \`${totalDur.toFixed(2)}s\`）`,
    `- 素材交付形态：\`media/SHOT_XXX.mp4\` 为已完成变速、定格、焦距构图（Reframe）、冲击特效、电影调色及黑场淡入淡出的 BT.709 定稿切片，导入剪辑软件所见即成片，并自带叠化把手帧`,
    `- 音频分轨：4 条独立 48 kHz / 16-bit PCM WAV（01_dialogue 对白、02_ambience 环境底噪、03_sfx 接缝+动作音效、04_bgm 配乐），与定稿时间轴 00:00:00:00 严格对齐`,
    `- 字幕文件：UTF-8 \`subtitles.srt\` 与完整样式/2D包装 \`subtitles.ass\``,
    "- media 中的同名 SRT 从各自片头归零，按成片毫秒时码左闭右开截取。无台词为空文件。溶解重叠区可同时出现在两个切片，整片请只用根目录字幕。",
    `- 多轨工程文件：\`timeline.fcpxml\`（Apple FCPXML 1.10 标准 \`<media-rep>\` 与真实 \`<transition>\`）、\`timeline.otio\`（OpenTimelineIO \`Timeline.1\` + \`Transition.1\`）、\`timeline.edl\`（CMX 3600）与 \`timeline.json\``,
    ``,
  ].join("\n"), "utf8");

  const licensesPath = path.join(packDir, "LICENSES.md");
  writeFileSync(licensesPath, [
    `# 第三方素材与字体许可说明`, ``,
    `- 内置中文字体：Google Noto Sans CJK SC（SIL Open Font License 1.1）`,
    `- 内置背景音乐/环境声/动作音效：CC0 / 程序化零版权合成，可商用再分发`,
    `- 安全声明：本精剪素材包仅包含媒体素材、字幕与时间轴元数据，不包含任何 API Key、OAuth 令牌或全局账号凭据。`,
    ``,
  ].join("\n"), "utf8");

  const filesToHash = [
    ...mediaFiles, ...clipTracks.map(t => t.file), stemRel.dialogue, stemRel.ambience, stemRel.sfx, stemRel.bgm,
    "subtitles.srt", "subtitles.ass", "timeline.fcpxml", "timeline.otio", "timeline.edl", "timeline.json", "TIMEBASE.md", "LICENSES.md",
  ];
  const checksumsPath = path.join(packDir, "CHECKSUMS.sha256");
  writeFileSync(checksumsPath, filesToHash.map((rel) => `${sha256File(path.join(packDir, rel))}  ${rel}`).join("\n") + "\n", "utf8");

  return {
    ok: true,
    packDir,
    mediaFiles,
    stemFiles: { dialogue: dialogueWav, ambience: ambienceWav, sfx: sfxWav, bgm: bgmWav },
    srtPath,
    assPath,
    edlPath,
    fcpxmlPath,
    otioPath,
    timelineJsonPath,
    timebaseDocPath,
    checksumsPath,
    licensesPath,
    message: `专业精剪素材包已导出至 ${packDir}（含 ${mediaFiles.length} 个定稿切片、4 条对齐 WAV 分轨、FCPXML 1.10、OTIO、ASS/SRT）。`,
  };
}
