import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveEffectiveSpeechTake, resolveShotTrimWindow } from "../../shared/media-selection";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { resolveEffectiveColorGrade } from "../../shared/types/v24-cinematics";
import { resolveEffectiveVideoDurationSec } from "./stream-duration";
import { probeMedia, renderShotSegment, resolveSpeechPreservingDurationSec } from "./export-segment";
import { probeFfmpegStatus } from "./ffmpeg-locator";
import { extractVideoLastFrame } from "./frame-extractor";
import { extractAdoptedHeadFrame, extractAdoptedTailClipSegment } from "./seam-clip-extractor";

type AdoptedVideo = { shot: Shot; take: Take };
type ReferenceMedia = { mediaPath: string; mediaSha256: string };

/** Use the same shot renderer as MP4 export, before inter-shot transitions and global subtitles. */
export async function extractSeamReferenceMedia(input: {
  workspace: ProjectWorkspace;
  previous?: AdoptedVideo;
  next?: AdoptedVideo;
  includePrevTailFrame: boolean;
  includeNextHeadFrame: boolean;
  includeTailClip: boolean;
  maxClipSec: number;
}): Promise<{ prevTail?: ReferenceMedia; nextHead?: ReferenceMedia; tailClip?: ReferenceMedia }> {
  const { workspace, previous, next, includePrevTailFrame, includeNextHeadFrame, includeTailClip } = input;
  if (!includePrevTailFrame && !includeNextHeadFrame && !includeTailClip) return {};
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
    throw new Error("未检测到 FFmpeg 或 FFprobe，无法生成接缝参考。");
  }
  const { ffmpegPath, ffprobePath } = ff;
  const projectDir = workspace.dirPath;
  const aspectRatio = workspace.project.aspectRatio;
  const scratch = await mkdtemp(path.join(tmpdir(), "aivora-seam-reference-"));

  async function render({ shot, take }: AdoptedVideo, index: number): Promise<string> {
    const speechTake = resolveEffectiveSpeechTake(shot, workspace.takes, workspace.assets).take;
    const timing = await resolveSpeechPreservingDurationSec({
      nominalDurationSec: resolveShotTrimWindow(shot).effectiveDurationSec,
      speechTake,
      speechOffsetSec: shot.speechOffsetSec,
      speechTrimEndSec: shot.speechTrimEndSec,
      dialogueText: shot.dialogue,
      projectDir,
      ffprobePath,
    });
    const episodeGrade = workspace.episodes.find((e) => e.id === shot.episodeId)?.colorGradePreset ?? "none";
    const segment = await renderShotSegment({
      dir: scratch, index, shot, take, speechTake, projectDir, aspectRatio, ffmpegPath, ffprobePath,
      overrideDurationSec: timing.renderDurationSec,
      colorGradePreset: resolveEffectiveColorGrade(episodeGrade, shot.colorGradePreset),
    });
    return path.join(scratch, segment);
  }

  try {
    const result: { prevTail?: ReferenceMedia; nextHead?: ReferenceMedia; tailClip?: ReferenceMedia } = {};
    if (previous && (includePrevTailFrame || includeTailClip)) {
      const videoAbsPath = await render(previous, 0);
      const duration = resolveEffectiveVideoDurationSec(await probeMedia(videoAbsPath, ffprobePath));
      if (duration === null || duration <= 0) throw new Error("未能确认上一镜采用画面的时长。");
      if (includePrevTailFrame) {
        result.prevTail = await extractVideoLastFrame({ videoAbsPath, projectDir, aspectRatio, seekEndSec: duration });
      }
      if (includeTailClip) {
        result.tailClip = await extractAdoptedTailClipSegment({
          videoAbsPath, projectDir, aspectRatio, trimOutSec: duration, maxClipSec: input.maxClipSec,
        });
      }
    }
    if (next && includeNextHeadFrame) {
      const videoAbsPath = await render(next, 1);
      result.nextHead = await extractAdoptedHeadFrame({ videoAbsPath, projectDir, aspectRatio });
    }
    return result;
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
