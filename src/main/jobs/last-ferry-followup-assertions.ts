import path from "node:path";
import { expect } from "vitest";
import type { Asset, Shot } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";
import type { ImportSeamCandidateResult } from "../../shared/types/seam-continuation";
import { runMediaBinary } from "../media/ffmpeg-locator";
import { renderSeamCandidateComparisonPreview } from "../media/seam-clip-extractor";
import { exportSeamContinuationFlowPack } from "../media/seam-continuation-pack";
import { evaluateDirectorProposalGrounding } from "../skills/director-grounding";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";

export async function expectMissingSceneBlocked(projects: ProjectStore, globalConfig: GlobalConfigStore, projectId: string, episodeId: string, shot15: Shot, shot16: Shot, dock: Asset, base: string) {
  projects.withProjectDb(projectId, (db) => db.run("UPDATE assets SET locked_ref = 0 WHERE id = ?", dock.id));
  const missing = await exportSeamContinuationFlowPack({ projects, globalConfig }, {
    projectId, episodeId, prevShotId: shot15.id, nextShotId: shot16.id,
    strategy: "new_angle", placement: "replace_next", handoffTarget: "flow_ingredients",
    targetDir: path.join(base, "must-not-pack"),
  });
  expect(missing.ok).toBe(false);
  expect(missing.message).toContain("已锁定场景图");
  projects.withProjectDb(projectId, (db) => db.run("UPDATE assets SET locked_ref = 1 WHERE id = ?", dock.id));
}

export async function expectPreviewKeepsAudio(projects: ProjectStore, projectId: string, episodeId: string, shot15: Shot, shot16: Shot, imp: ImportSeamCandidateResult, ffmpegPath: string) {
  const pending = projects.openProject(projectId);
  const comparison = await renderSeamCandidateComparisonPreview({
    workspace: pending, projectDir: pending.dirPath, episodeId, prevShotId: shot15.id,
    nextShotId: shot16.id, placement: "replace_next", candidateMediaPath: imp.candidate!.mediaPath!,
    candidateDurationSec: imp.candidate!.durationSec, keepOriginalAudio: true,
  });
  expect(comparison.ok, comparison.message).toBe(true);
  const previewAudio = await runMediaBinary(ffmpegPath, [
    "-hide_banner", "-ss", "1.2", "-i", path.join(pending.dirPath, comparison.candidateMediaPath!),
    "-af", "volumedetect", "-f", "null", "-",
  ]);
  expect(Number(/mean_volume:\s*([-\d.]+)/.exec(previewAudio.stderr)?.[1])).toBeGreaterThan(-35);
  expect(projects.openProject(projectId).shots.find((shot) => shot.id === shot16.id)?.selectedSpeechTakeId).toBeNull();
}

export function expectMixedEndingCoverage(originalProposal: DirectorProposal) {
  const sameParagraphEnding = "沈叔低声说：“谢谢。”那艘末班渡船终于隐没在漆黑的江面雨幕之中。";
  const lastScene = originalProposal.scenes.at(-1)!;
  const covered = { ...originalProposal, scenes: [{
    ...lastScene, shots: [lastScene.shots[1]!, lastScene.shots.at(-1)!],
  }] };
  expect(evaluateDirectorProposalGrounding(covered, sameParagraphEnding).endingCovered).toBe(true);
  const incomplete = { ...covered, scenes: [{ ...lastScene, shots: [lastScene.shots[1]!] }] };
  expect(evaluateDirectorProposalGrounding(incomplete, sameParagraphEnding).endingCovered).toBe(false);
  const captionOnly = { ...covered, scenes: covered.scenes.map((sc) => ({
    ...sc, shots: sc.shots.map((shot) => ({ ...shot, dialogue: "", subtitle: shot.dialogue })),
  })) };
  expect(evaluateDirectorProposalGrounding(captionOnly, sameParagraphEnding).endingCovered).toBe(false);
}
