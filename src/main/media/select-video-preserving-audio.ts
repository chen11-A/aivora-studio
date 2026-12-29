import { assertTakeMutable } from "../storage/local-rejection";
import { isVideoMediaPath, resolveActiveVisualTake, resolveEffectiveSpeechTake, resolveShotTrimWindow } from "../../shared/media-selection";
import { CandidateVideoTimingSchema, type CandidateVideoTiming } from "../../shared/candidate-video-timing";
import { takeSelectionSnapshot } from "../../shared/take-selection-history";
import type { ProjectStore } from "../storage/project-store";
import { readShotByIdFromDb } from "../storage/project-reader";
import { selectTakeInDb, updateShotInDb } from "../storage/shot-mutations";
import { resolveConfinedMediaPath } from "./media-protocol";
import { probeFileDurationSec } from "./motion-filters";
import { buildPreservedNativeAudioFromTake, checkPreservedSeamDuration } from "./preserve-original-audio";
import { checkVideoFileCoverage } from "./source-coverage";
import { probeFfmpegStatus } from "./ffmpeg-locator";

export async function prepareVideoPreservingAudio(projects: ProjectStore, input: { projectId: string; shotId: string; takeId: string; candidateTiming?: CandidateVideoTiming }) {
  const ws = projects.openProject(input.projectId), shot = ws.shots.find((item) => item.id === input.shotId);
  const incoming = ws.takes.find((item) => item.id === input.takeId && item.shotId === input.shotId && item.kind === "video");
  if (!shot || !incoming) throw new Error("指定的候选视频不存在或不属于当前镜头");
  const timing = input.candidateTiming ? CandidateVideoTimingSchema.parse(input.candidateTiming) : undefined;
  const targetShot = timing ? { ...shot, ...timing, freezeTailSec: 0 } : shot;
  if (timing && Math.abs(resolveShotTrimWindow(targetShot).effectiveDurationSec - resolveShotTrimWindow(shot).effectiveDurationSec) > 0.05) {
    throw new Error("候选画面的播放时长需与当前镜头一致；请调整裁点或速度。");
  }
  let verifiedDurationSec: number | undefined;
  if (isVideoMediaPath(incoming.mediaPath)) {
    const file = resolveConfinedMediaPath(ws.dirPath, incoming.mediaPath);
    const duration = file ? await probeFileDurationSec(file, "video") : null;
    checkPreservedSeamDuration(targetShot, duration);
    verifiedDurationSec = duration ?? undefined;
  }
  const before = takeSelectionSnapshot(shot), source = resolveActiveVisualTake(shot, ws.takes);
  const speech = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
  const preserved = shot.nativeAudioEnabled !== false && source && source.id !== incoming.id && isVideoMediaPath(source.mediaPath)
    ? await buildPreservedNativeAudioFromTake({ projectDir: ws.dirPath, shot, take: source, hasActiveSpeechTake: Boolean(speech) }) : null;
  if (!preserved && !shot.preservedNativeAudio && !speech) throw new Error("当前镜头没有可保留的原声或配音，请先确认声音方案。");
  if (isVideoMediaPath(incoming.mediaPath)) {
    const ff = await probeFfmpegStatus(), file = resolveConfinedMediaPath(ws.dirPath, incoming.mediaPath);
    if (!ff.available || !ff.ffprobePath || !file) throw new Error("无法核验候选画面和原声的覆盖时长。");
    const effectiveShot = shot.nativeAudioEnabled === false ? targetShot : { ...targetShot, nativeAudioEnabled: false, preservedNativeAudio: preserved };
    const problem = await checkVideoFileCoverage({ workspace: ws, shot: effectiveShot, file, ffprobePath: ff.ffprobePath, keepOriginalAudio: true });
    if (problem) throw new Error(problem);
  }
  return { before, shot, timing, preserved, verifiedDurationSec };
}

export async function selectVideoPreservingAudio(projects: ProjectStore, input: Parameters<typeof prepareVideoPreservingAudio>[1]) {
  const { before, shot, timing, preserved, verifiedDurationSec } = await prepareVideoPreservingAudio(projects, input);
  projects.withProjectDb(input.projectId, (db) => db.transaction(() => {
    assertTakeMutable(projects.openProject(input.projectId), input.takeId);
    const current = readShotByIdFromDb(db, input.shotId);
    if (!current || JSON.stringify(takeSelectionSnapshot(current)) !== JSON.stringify(before)) throw new Error("画面或声音在准备期间已变化，请重新确认。");
    if (shot.nativeAudioEnabled !== false || timing) updateShotInDb(db, { projectId: input.projectId, shotId: input.shotId, ...(shot.nativeAudioEnabled !== false ? { nativeAudioEnabled: false, preservedNativeAudio: preserved } : {}), ...(timing ? { ...timing, freezeTailSec: 0 } : {}) });
    selectTakeInDb(db, { ...input, kind: "video", verifiedDurationSec }, "preserved");
  }));
  return projects.openProject(input.projectId);
}
