import { mkdtemp, rm } from "node:fs/promises";
import { motionReviewProblems } from "./motion-review-integrity";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveEffectiveSpeechTake, resolveShotTrimWindow } from "../../shared/media-selection";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { resolveEffectiveColorGrade } from "../../shared/types/v24-cinematics";
import { resolveEffectiveVideoDurationSec } from "./stream-duration";
import { probeMedia, renderShotSegment, resolveSpeechPreservingDurationSec } from "./export-segment";
import { probeFfmpegStatus } from "./ffmpeg-locator";
import { extractVideoLastFrame } from "./frame-extractor";
import { resolveConfinedMediaPath } from "./media-protocol";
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
  for (const selected of [previous && (includePrevTailFrame || includeTailClip) ? previous : null, next && includeNextHeadFrame ? next : null]) {
    if (!selected) continue;
    const problem = motionReviewProblems(workspace, selected.shot.episodeId, [selected.shot.id])[0];
    if (problem) throw new Error(problem);
  }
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
        const sourcePath = resolveConfinedMediaPath(projectDir, previous.take.mediaPath);
        const sourceDuration = sourcePath
          ? resolveEffectiveVideoDurationSec(await probeMedia(sourcePath, ffprobePath))
          : null;
        if (sourceDuration === null) throw new Error("未能确认上一镜原片的画面时长。");
        const window = resolveShotTrimWindow(previous.shot);
        const movingSec = Math.max(0, Math.min(window.sourceDurationSec, sourceDuration - window.trimInSec)) / window.playbackRate;
        // Do not hand a model an entirely synthetic hold as if it were motion evidence.
        if (duration - input.maxClipSec >= movingSec - 1 / 30) {
          throw new Error("上一镜最后一段只有定格，不能用来续拍动作。请改用「首尾帧」，或缩短上一镜的定格再打包。");
        }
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
