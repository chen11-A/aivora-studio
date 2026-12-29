import { isVideoMediaPath, resolveActiveVisualTake, resolveShotTrimWindow } from "./media-selection";
import { deterministicDigestHex } from "./studio-truth";
import type { ProjectWorkspace, Shot } from "./types/domain";

export type ReviewConfirmation = {
  digest: string;
  picture: boolean;
  action: boolean;
  problem?: "画面跳变" | "动作因果不接";
};

export function seamVisualDigest(workspace: ProjectWorkspace, prev: Shot, next: Shot): string {
  const shotKey = (shot: Shot) => {
    const take = resolveActiveVisualTake(shot, workspace.takes);
    const win = resolveShotTrimWindow(shot);
    return [shot.id, take?.id, take?.mediaPath, take?.mediaSha256, shot.visualPrompt, shot.dialogue,
      shot.performanceSheet?.endingState ?? "", shot.performanceSheet?.openingState ?? "", win.trimInSec, win.trimOutSec, win.playbackRate,
      win.freezeTailSec, shot.reframe?.zoom ?? 1, shot.reframe?.panX ?? 0, shot.reframe?.panY ?? 0,
      shot.cameraMove, shot.colorGradePreset, shot.impactFx, shot.overlayCard ?? null,
      ...(shot.frameCadence && shot.frameCadence !== "native" ? [shot.frameCadence] : [])];
  };
  const transition = prev.seamTransitionType ?? "cut";
  return deterministicDigestHex(JSON.stringify([
    workspace.project.aspectRatio, workspace.episodes.find((e) => e.id === prev.episodeId)?.colorGradePreset,
    shotKey(prev), shotKey(next), transition, transition === "cut" ? null : prev.seamTransitionSec ?? 0.4,
  ]));
}

// Preview-only alternatives (unselected clips, stills, placeholders) never certify a moving join.
export function adoptedPair(workspace: ProjectWorkspace, prev: Shot, next: Shot) {
  const a = resolveActiveVisualTake(prev, workspace.takes);
  const b = resolveActiveVisualTake(next, workspace.takes);
  if (a?.kind !== "video" || b?.kind !== "video" ||
      !isVideoMediaPath(a.mediaPath) || !isVideoMediaPath(b.mediaPath)) return null;
  const tail = resolveShotTrimWindow(prev).trimOutSec;
  const head = resolveShotTrimWindow(next).trimInSec;
  return {
    digest: seamVisualDigest(workspace, prev, next),
    label: `前镜第 ${a.versionNumber} 版，剪至 ${tail.toFixed(2)} 秒 → 后镜第 ${b.versionNumber} 版，从 ${head.toFixed(2)} 秒起`,
  };
}
