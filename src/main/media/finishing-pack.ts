import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  resolveActiveVisualTake,
  resolveEffectiveSpeechTake,
  resolvePreviewVisualTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { resolveEffectiveColorGrade } from "../../shared/types/v24-cinematics";
import { renderSeamSfxBusWav, renderSegmentedBgmBusWav } from "./bgm-sfx-composer";
import { BASE_FFMPEG } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { resolveBundledFontInfo } from "./font-locator";
import { resolveConfinedMediaPath } from "./media-protocol";
import { buildFcpxml110, buildOtioTimelineJson, type NleClipEvent } from "./nle-exporters";
import { buildEpisodeOverlayAssEvents } from "./overlay-ass";
import { renderActionSfxBusWav, renderAmbienceStemWav } from "./soundscape-composer";
import { generateSubtitles, type SubtitleCueInput } from "./subtitles";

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
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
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

/**
 * F18 + v2.4: Exports a clean, relinkable Standard Finishing Pack for Premiere / DaVinci / FCP:
 * - `media/`: ordered relinkable media clips
 * - `audio_stems/`: 4 separate 48kHz PCM WAV stems (01_dialogue, real 02_ambience, real 03_sfx [seam+action], 04_bgm)
 * - `subtitles.srt` + `subtitles.ass` (karaoke + 2D vector overlays)
 * - `timeline.fcpxml` (FCPXML 1.10) + `timeline.otio` (OpenTimelineIO Timeline.1) + `timeline.edl` + `timeline.json`
 * - `TIMEBASE.md`, `CHECKSUMS.sha256`, `LICENSES.md` (strictly zero credentials!)
 */
export async function exportStandardFinishingPack(input: {
  workspace: ProjectWorkspace;
  projectDir: string;
  episodeId: string;
  targetDir: string;
  fps?: FinishingPackFps;
}): Promise<FinishingPackResult> {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) throw new Error(ff.message);
  const ffmpeg = ff.ffmpegPath;
  const fps: FinishingPackFps = input.fps ?? "30/1";
  const fpsInt = fps === "24000/1001" ? 24 : 30;
  const episode = input.workspace.episodes.find((e) => e.id === input.episodeId);
  if (!episode) throw new Error("找不到指定分集");

  const epShots = input.workspace.shots
    .filter((s) => s.episodeId === input.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  if (epShots.length === 0) throw new Error("当前分集尚无镜头，无法导出精剪素材包");

  const packDir = path.resolve(input.targetDir);
  const mediaDir = path.join(packDir, "media");
  const stemsDir = path.join(packDir, "audio_stems");
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(stemsDir, { recursive: true });

  const mediaFiles: string[] = [];
  const cues: SubtitleCueInput[] = [];
  const edlLines: string[] = [
    `TITLE: ${input.workspace.project.name} - ${episode.title}`,
    `FCM: NON-DROP FRAME`,
    "",
  ];
  const timelineEvents: Array<Record<string, unknown>> = [];
  const nleEvents: NleClipEvent[] = [];
  const speechSegments: Array<{ path: string | null; durationSec: number }> = [];
  const finishingWindows: Array<{ startSec: number; endSec: number }> = [];

  let cursorSec = 0;
  for (let i = 0; i < epShots.length; i += 1) {
    const shot = epShots[i]!;
    const win = resolveShotTrimWindow(shot);
    const dur = win.effectiveDurationSec;
    const visual =
      resolveActiveVisualTake(shot, input.workspace.takes) ??
      resolvePreviewVisualTake(shot, input.workspace.takes);
    const speech = resolveEffectiveSpeechTake(shot, input.workspace.takes, input.workspace.assets).take;

    let relinkFileName = "";
    if (visual) {
      const abs = resolveConfinedMediaPath(input.projectDir, visual.mediaPath);
      if (abs && existsSync(abs)) {
        const ext = path.extname(abs) || ".mp4";
        relinkFileName = `SHOT_${String(i + 1).padStart(3, "0")}${ext}`;
        copyFileSync(abs, path.join(mediaDir, relinkFileName));
        mediaFiles.push(`media/${relinkFileName}`);
      }
    }

    const speechAbs = speech ? resolveConfinedMediaPath(input.projectDir, speech.mediaPath) : null;
    speechSegments.push({ path: speechAbs && existsSync(speechAbs) ? speechAbs : null, durationSec: dur });

    if (shot.subtitle.trim()) {
      cues.push({
        shotId: shot.id,
        start: cursorSec,
        end: Number((cursorSec + dur).toFixed(2)),
        speaker: shot.speaker,
        text: shot.subtitle.trim(),
      });
    }

    const recIn = secondsToSmpte(cursorSec, fpsInt);
    const recOut = secondsToSmpte(cursorSec + dur, fpsInt);
    const srcIn = secondsToSmpte(win.trimInSec, fpsInt);
    const srcOut = secondsToSmpte(win.trimInSec + win.sourceDurationSec, fpsInt);
    const evNum = String(i + 1).padStart(3, "0");
    edlLines.push(`${evNum}  AX       V     C        ${srcIn} ${srcOut} ${recIn} ${recOut}`);
    if (relinkFileName) edlLines.push(`* FROM CLIP NAME: ${relinkFileName}`);
    edlLines.push(`* COMMENT: ${shot.title}`);

    const effGrade = resolveEffectiveColorGrade(episode.colorGradePreset, shot.colorGradePreset);
    const mediaRelPath = relinkFileName ? `media/${relinkFileName}` : `media/SHOT_${evNum}.mp4`;
    finishingWindows.push({ startSec: cursorSec, endSec: Number((cursorSec + dur).toFixed(3)) });
    nleEvents.push({
      index: i + 1,
      shotId: shot.id,
      title: shot.title,
      mediaRelPath,
      sourceInSec: win.trimInSec,
      sourceOutSec: Number((win.trimInSec + win.sourceDurationSec).toFixed(3)),
      recordInSec: Number(cursorSec.toFixed(3)),
      recordOutSec: Number((cursorSec + dur).toFixed(3)),
      durationSec: dur,
      playbackRate: win.playbackRate,
      freezeTailSec: win.freezeTailSec,
      impactFx: shot.impactFx ?? "none",
      colorGrade: effGrade,
      subtitle: shot.subtitle,
      overlayTitle: shot.overlayCard?.title,
    });
    timelineEvents.push({
      index: i + 1,
      shotId: shot.id,
      title: shot.title,
      relinkMediaPath: relinkFileName ? `media/${relinkFileName}` : null,
      sourceInSec: win.trimInSec,
      sourceOutSec: Number((win.trimInSec + win.sourceDurationSec).toFixed(3)),
      recordInSec: Number(cursorSec.toFixed(3)),
      recordOutSec: Number((cursorSec + dur).toFixed(3)),
      durationSec: dur,
      playbackRate: win.playbackRate,
      freezeTailSec: win.freezeTailSec,
      impactFx: shot.impactFx ?? "none",
      colorGrade: effGrade,
      reframe: shot.reframe ?? null,
      cameraMove: shot.cameraMove,
      speaker: shot.speaker,
      subtitle: shot.subtitle,
    });

    cursorSec = Number((cursorSec + dur).toFixed(3));
  }

  const dialogueWav = path.join(stemsDir, "01_dialogue.wav");
  const ambienceWav = path.join(stemsDir, "02_ambience.wav");
  const sfxWav = path.join(stemsDir, "03_sfx.wav");
  const bgmWav = path.join(stemsDir, "04_bgm.wav");
  const totalDur = Math.max(0.5, cursorSec);
  const runMedia = (bin: string, args: string[], opts?: { cwd?: string }) => runMediaBinary(bin, args, opts);

  // 1. Dialogue stem
  const dlgArgs: string[] = [...BASE_FFMPEG];
  const dlgFilterParts: string[] = [];
  for (let i = 0; i < speechSegments.length; i += 1) {
    const seg = speechSegments[i]!;
    if (seg.path) dlgArgs.push("-i", seg.path);
    else dlgArgs.push("-f", "lavfi", "-t", seg.durationSec.toFixed(2), "-i", "anullsrc=r=48000:cl=stereo");
    dlgFilterParts.push(
      `[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo,apad=whole_dur=${seg.durationSec.toFixed(2)},atrim=0:${seg.durationSec.toFixed(2)}[d${i}]`,
    );
  }
  const dlgInputs = speechSegments.map((_, i) => `[d${i}]`).join("");
  dlgArgs.push(
    "-filter_complex", `${dlgFilterParts.join(";")};${dlgInputs}concat=n=${speechSegments.length}:v=0:a=1[dout]`,
    "-map", "[dout]", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", dialogueWav,
  );
  await runMediaBinary(ffmpeg, dlgArgs);

  // 2. Real Ambience stem (v2.3/v2.4 procedural ambience bed, or clean silent bed when none)
  const ambStem = await renderAmbienceStemWav({
    ambiencePreset: episode.ambiencePreset,
    ambienceVolumeDb: episode.ambienceVolumeDb,
    totalDurationSec: totalDur,
    outWavPath: ambienceWav,
    ffmpegPath: ffmpeg,
    run: runMedia,
  });
  if (!ambStem.hasAmbience) await generateSilentWav(ffmpeg, totalDur, ambienceWav);

  // 3. Real SFX stem (seam SFX + v2.3 in-shot action SFX cues combined)
  const seamTmpWav = path.join(stemsDir, ".seam_sfx_tmp.wav");
  const actionTmpWav = path.join(stemsDir, ".action_sfx_tmp.wav");
  try {
    const seamStem = await renderSeamSfxBusWav({
      epShots, shotWindows: finishingWindows, totalDurationSec: totalDur,
      outWavPath: seamTmpWav, ffmpegPath: ffmpeg, run: runMedia,
    });
    const actionStem = await renderActionSfxBusWav({
      epShots, shotWindows: finishingWindows, totalDurationSec: totalDur,
      outWavPath: actionTmpWav, ffmpegPath: ffmpeg, run: runMedia,
    });
    if (seamStem.hasSfx && actionStem.hasActionSfx) {
      await runMediaBinary(ffmpeg, [
        ...BASE_FFMPEG, "-i", seamTmpWav, "-i", actionTmpWav,
        "-filter_complex",
        `[0:a:0][1:a:0]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[sfxout]`,
        "-map", "[sfxout]", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", sfxWav,
      ]);
    } else if (seamStem.hasSfx) {
      copyFileSync(seamTmpWav, sfxWav);
    } else if (actionStem.hasActionSfx) {
      copyFileSync(actionTmpWav, sfxWav);
    } else {
      await generateSilentWav(ffmpeg, totalDur, sfxWav);
    }
  } finally {
    if (existsSync(seamTmpWav)) rmSync(seamTmpWav, { force: true });
    if (existsSync(actionTmpWav)) rmSync(actionTmpWav, { force: true });
  }

  // 4. BGM stem
  const bgmStem = await renderSegmentedBgmBusWav({
    workspace: input.workspace, projectDir: input.projectDir, episodeId: input.episodeId,
    epShots, shotWindows: finishingWindows, duckWindows: [], totalDurationSec: totalDur,
    outWavPath: bgmWav, ffmpegPath: ffmpeg, ffprobePath: ff.ffprobePath!, run: runMedia,
  });
  if (!bgmStem.hasBgm) await generateSilentWav(ffmpeg, totalDur, bgmWav);

  // Subtitles SRT + ASS (karaoke + 2D vector overlays)
  const fontInfo = resolveBundledFontInfo();
  const overlayEvents = buildEpisodeOverlayAssEvents({
    epShots, shotWindows: finishingWindows, aspectRatio: input.workspace.project.aspectRatio,
    fontFamily: fontInfo.fontFamily,
  });
  const subs = generateSubtitles(cues, {
    aspectRatio: input.workspace.project.aspectRatio, style: input.workspace.project.subtitleStyle,
    fontFamily: fontInfo.fontFamily, extraAssEvents: overlayEvents,
  });
  const srtPath = path.join(packDir, "subtitles.srt");
  const assPath = path.join(packDir, "subtitles.ass");
  writeFileSync(srtPath, subs.srt, "utf8");
  writeFileSync(assPath, subs.ass, "utf8");

  // Rational-fps EDL, FCPXML 1.10, OTIO Timeline.1 & JSON
  const edlPath = path.join(packDir, "timeline.edl");
  writeFileSync(edlPath, edlLines.join("\n") + "\n", "utf8");

  const stemRel = {
    dialogue: "audio_stems/01_dialogue.wav",
    ambience: "audio_stems/02_ambience.wav",
    sfx: "audio_stems/03_sfx.wav",
    bgm: "audio_stems/04_bgm.wav",
  };
  const nleInput = {
    projectName: input.workspace.project.name,
    episodeTitle: episode.title,
    aspectRatio: input.workspace.project.aspectRatio,
    fps,
    totalDurationSec: totalDur,
    events: nleEvents,
    stems: stemRel,
  };
  const fcpxmlPath = path.join(packDir, "timeline.fcpxml");
  writeFileSync(fcpxmlPath, buildFcpxml110(nleInput), "utf8");
  const otioPath = path.join(packDir, "timeline.otio");
  writeFileSync(otioPath, buildOtioTimelineJson(nleInput), "utf8");

  const timelineJsonPath = path.join(packDir, "timeline.json");
  writeFileSync(
    timelineJsonPath,
    JSON.stringify(
      {
        schemaVersion: "aivora-finishing-pack/2.4",
        projectName: input.workspace.project.name,
        episodeId: episode.id,
        episodeTitle: episode.title,
        aspectRatio: input.workspace.project.aspectRatio,
        rationalFps: fps,
        audioSampleRateHz: 48000,
        audioChannels: 2,
        totalDurationSec: totalDur,
        stems: stemRel,
        subtitlesSrt: "subtitles.srt",
        subtitlesAss: "subtitles.ass",
        edl: "timeline.edl",
        fcpxml: "timeline.fcpxml",
        otio: "timeline.otio",
        events: timelineEvents,
      },
      null,
      2,
    ),
    "utf8",
  );

  const timebaseDocPath = path.join(packDir, "TIMEBASE.md");
  writeFileSync(
    timebaseDocPath,
    [
      `# AIVORA Studio 标准精剪素材包时间基说明（v2.4）`,
      ``,
      `- 作品：${input.workspace.project.name} · ${episode.title}`,
      `- 画幅：${input.workspace.project.aspectRatio}（BT.709 SDR）`,
      `- 有理数帧率：\`${fps}\`（SMPTE Non-Drop Frame）`,
      `- 音频分轨：4 条独立 48 kHz / 16-bit PCM WAV（01_dialogue 对白、02_ambience 环境底噪、03_sfx 接缝+动作音效、04_bgm 配乐），与主时间轴 00:00:00:00 严格对齐`,
      `- 字幕文件：UTF-8 \`subtitles.srt\` 与完整样式/2D包装 \`subtitles.ass\``,
      `- 多轨工程文件：\`timeline.fcpxml\`（FCPXML 1.10，支持 DaVinci Resolve / Final Cut Pro / Premiere）、\`timeline.otio\`（OpenTimelineIO Timeline.1）、\`timeline.edl\`（CMX 3600）与 \`timeline.json\``,
      ``,
    ].join("\n"),
    "utf8",
  );

  const licensesPath = path.join(packDir, "LICENSES.md");
  writeFileSync(
    licensesPath,
    [
      `# 第三方素材与字体许可说明`,
      ``,
      `- 内置中文字体：Google Noto Sans CJK SC（SIL Open Font License 1.1）`,
      `- 内置背景音乐/环境声/动作音效：CC0 / 程序化零版权合成，可商用再分发`,
      `- 安全声明：本精剪素材包仅包含媒体素材、字幕与时间轴元数据，不包含任何 API Key、OAuth 令牌或全局账号凭据。`,
      ``,
    ].join("\n"),
    "utf8",
  );

  const filesToHash = [
    ...mediaFiles,
    stemRel.dialogue,
    stemRel.ambience,
    stemRel.sfx,
    stemRel.bgm,
    "subtitles.srt",
    "subtitles.ass",
    "timeline.fcpxml",
    "timeline.otio",
    "timeline.edl",
    "timeline.json",
    "TIMEBASE.md",
    "LICENSES.md",
  ];
  const checksumLines = filesToHash.map((rel) => `${sha256File(path.join(packDir, rel))}  ${rel}`);
  const checksumsPath = path.join(packDir, "CHECKSUMS.sha256");
  writeFileSync(checksumsPath, checksumLines.join("\n") + "\n", "utf8");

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
    message: `专业精剪素材包已导出至 ${packDir}（含 ${mediaFiles.length} 个素材、4 条实声 WAV 分轨、FCPXML 1.10、OTIO、ASS/SRT）。`,
  };
}
