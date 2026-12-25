import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import type { Asset, Shot } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";
import type { ImportSeamCandidateResult } from "../../shared/types/seam-continuation";
import { runMediaBinary } from "../media/ffmpeg-locator";
import { renderSeamCandidateComparisonPreview } from "../media/seam-clip-extractor";
import { exportSeamContinuationFlowPack } from "../media/seam-continuation-pack";
import {
  adoptSeamContinuationCandidate,
  importSeamContinuationCandidate,
} from "../media/seam-continuation-service";
import { evaluateDirectorProposalGrounding } from "../skills/director-grounding";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";

export async function expectMissingSceneBlocked(
  projects: ProjectStore,
  globalConfig: GlobalConfigStore,
  projectId: string,
  episodeId: string,
  shot15: Shot,
  shot16: Shot,
  dock: Asset,
  base: string,
  packedOutputDir?: string,
) {
  // 1. Open actual exported folder and verify packed 场景_码头 image bytes match dock.png (never canopy or portrait)
  if (packedOutputDir) {
    const uploadDir = path.join(packedOutputDir, "上传素材");
    const dockPackedName = readdirSync(uploadDir).find((n) => n.includes("场景_码头"));
    expect(dockPackedName).toBeTruthy();
    const packedBytes = readFileSync(path.join(uploadDir, dockPackedName!));
    const expectedDockBytes = readFileSync(path.join(base, "dock.png"));
    expect(packedBytes.equals(expectedDockBytes)).toBe(true);
  }

  // 2. Unlocked target scene asset -> blocked with prompt to lock in Cast/Scene stage, zero files written
  const blockedDir1 = path.join(base, "must-not-pack-unlocked");
  projects.withProjectDb(projectId, (db) => db.run("UPDATE assets SET locked_ref = 0 WHERE id = ?", dock.id));
  const missingUnlocked = await exportSeamContinuationFlowPack(
    { projects, globalConfig },
    {
      projectId,
      episodeId,
      prevShotId: shot15.id,
      nextShotId: shot16.id,
      strategy: "new_angle",
      placement: "replace_next",
      handoffTarget: "flow_ingredients",
      targetDir: blockedDir1,
    },
  );
  expect(missingUnlocked.ok).toBe(false);
  expect(missingUnlocked.message).toContain("已锁定场景图");
  expect(existsSync(blockedDir1)).toBe(false);

  // 3. Target scene asset NOT YET CREATED at all (while departing 雨棚 -> 露天码头, character portraits locked) -> still blocked!
  const blockedDir2 = path.join(base, "must-not-pack-uncreated");
  const savedDockRow = projects.withProjectDb(projectId, (db) =>
    db.get<Record<string, unknown>>("SELECT * FROM assets WHERE id = ?", dock.id),
  )!;
  projects.withProjectDb(projectId, (db) => db.run("DELETE FROM assets WHERE id = ?", dock.id));
  try {
    const missingUncreated = await exportSeamContinuationFlowPack(
      { projects, globalConfig },
      {
        projectId,
        episodeId,
        prevShotId: shot15.id,
        nextShotId: shot16.id,
        strategy: "new_angle",
        placement: "replace_next",
        handoffTarget: "flow_ingredients",
        targetDir: blockedDir2,
      },
    );
    expect(missingUncreated.ok).toBe(false);
    expect(missingUncreated.message).toContain("已锁定场景图");
    expect(missingUncreated.message).toContain("露天码头");
    expect(existsSync(blockedDir2)).toBe(false);
  } finally {
    projects.withProjectDb(projectId, (db) => {
      db.run(
        `INSERT INTO assets (id, project_id, kind, name, description, lighting_notes, media_path, media_sha256, candidate_paths_json, locked_ref, voice_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        savedDockRow.id as string,
        savedDockRow.project_id as string,
        savedDockRow.kind as string,
        savedDockRow.name as string,
        savedDockRow.description as string,
        (savedDockRow.lighting_notes as string | null) ?? null,
        (savedDockRow.media_path as string | null) ?? null,
        (savedDockRow.media_sha256 as string | null) ?? null,
        String(savedDockRow.candidate_paths_json ?? "[]"),
        (savedDockRow.voice_id as string | null) ?? null,
        savedDockRow.updated_at as string,
      );
    });
  }
}

export async function expectPreviewKeepsAudio(
  projects: ProjectStore,
  projectId: string,
  episodeId: string,
  shot15: Shot,
  shot16: Shot,
  imp: ImportSeamCandidateResult,
  ffmpegPath: string,
  base?: string,
) {
  // Seed 4 episode-level subtitle cues to verify adopt replace_next keeps shot count & all 4 subtitle cues invariant
  const fourCues = [
    { id: "cue_1", startSec: 0.2, endSec: 1.1, text: "夜雨还在下。" },
    { id: "cue_2", startSec: 1.2, endSec: 1.9, text: "钥匙给你。" },
    { id: "cue_3", startSec: 2.1, endSec: 3.4, text: "谢谢。" },
    { id: "cue_4", startSec: 3.6, endSec: 4.3, text: "路上小心。" },
  ];
  projects.withProjectDb(projectId, (db) => {
    db.run("UPDATE episodes SET subtitle_cues_json = ? WHERE id = ?", JSON.stringify(fourCues), episodeId);
  });

  // 1. Short candidate (0.9s < 2.4s cut point) MUST be blocked in both A/B preview and adoption when keepOriginalAudio=true
  if (base) {
    const shortMp4 = path.join(base, "shot16_too_short_0p9s.mp4");
    await runMediaBinary(ffmpegPath, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x446688:s=320x180:r=24:d=0.9",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", shortMp4,
    ]);
    const shortImp = await importSeamContinuationCandidate(
      { projects },
      {
        projectId,
        episodeId,
        prevShotId: shot15.id,
        nextShotId: shot16.id,
        strategy: "new_angle",
        placement: "replace_next",
        handoffTarget: "flow_ingredients",
        sourceFilePath: shortMp4,
      },
    );
    expect(shortImp.ok).toBe(true);
    const wsWithShort = projects.openProject(projectId);
    const shortPreview = await renderSeamCandidateComparisonPreview({
      workspace: wsWithShort,
      projectDir: wsWithShort.dirPath,
      episodeId,
      prevShotId: shot15.id,
      nextShotId: shot16.id,
      placement: "replace_next",
      candidateMediaPath: shortImp.candidate!.mediaPath!,
      candidateDurationSec: shortImp.candidate!.durationSec,
      keepOriginalAudio: true,
    });
    expect(shortPreview.ok).toBe(false);
    expect(shortPreview.message).toContain("候选画面不够长");

    const shortAdopt = await adoptSeamContinuationCandidate(
      { projects },
      {
        projectId,
        episodeId,
        nextShotId: shot16.id,
        candidateId: shortImp.candidate!.id,
        keepOriginalAudio: true,
      },
    );
    expect(shortAdopt.ok).toBe(false);
    expect(shortAdopt.message).toMatch(/候选画面不够长|短于源出点/);
  }

  // 2. Valid candidate A/B preview preserves original 660Hz voice without mutating DB
  const pending = projects.openProject(projectId);
  const shotsBeforeCount = pending.shots.filter((s) => s.episodeId === episodeId).length;
  const comparison = await renderSeamCandidateComparisonPreview({
    workspace: pending,
    projectDir: pending.dirPath,
    episodeId,
    prevShotId: shot15.id,
    nextShotId: shot16.id,
    placement: "replace_next",
    candidateMediaPath: imp.candidate!.mediaPath!,
    candidateDurationSec: null, // Also verifies fallback ffprobe duration resolution when metadata durationSec is null
    keepOriginalAudio: true,
  });
  expect(comparison.ok, comparison.message).toBe(true);
  const candPrevAbs = path.join(pending.dirPath, comparison.candidateMediaPath!);
  const probeBandDb = async (fileAbs: string, hz: number) => {
    const out = await runMediaBinary(ffmpegPath, [
      "-hide_banner", "-ss", "2.1", "-t", "1.4", "-i", fileAbs,
      "-af", `bandpass=f=${hz}:width_type=h:w=120,volumedetect`, "-f", "null", "-",
    ]);
    const raw = /mean_volume:\s*([-\d.]+|-inf)/.exec(out.stderr)?.[1] ?? "-99";
    return raw === "-inf" ? -99 : Number(raw);
  };
  expect(await probeBandDb(candPrevAbs, 660)).toBeGreaterThan(-38); // Preserved 660Hz "谢谢" audible!
  expect(await probeBandDb(candPrevAbs, 1760)).toBeLessThan(-48); // New candidate 1760Hz embedded noise muted!

  const afterPreviewWs = projects.openProject(projectId);
  expect(afterPreviewWs.shots.find((shot) => shot.id === shot16.id)?.selectedSpeechTakeId).toBeNull();
  expect(afterPreviewWs.shots.filter((s) => s.episodeId === episodeId)).toHaveLength(shotsBeforeCount);
  expect(afterPreviewWs.episodes.find((e) => e.id === episodeId)?.subtitleCues).toEqual(fourCues);
}

export async function expectPostAdoptTimelineInvariance(
  projects: ProjectStore,
  projectId: string,
  episodeId: string,
  expectedShotCount: number,
  shot15?: Shot,
  shot16?: Shot,
  imp?: ImportSeamCandidateResult,
  ffmpegPath?: string,
) {
  const ws = projects.openProject(projectId);
  expect(ws.shots.filter((s) => s.episodeId === episodeId)).toHaveLength(expectedShotCount);
  expect(ws.episodes.find((e) => e.id === episodeId)?.subtitleCues).toHaveLength(4);
  // Explicitly unchecking keepOriginalAudio=false after prior preserved-audio adoption restores new video's 1760Hz audio in preview
  if (shot15 && shot16 && imp && ffmpegPath) {
    const uncheckPrev = await renderSeamCandidateComparisonPreview({
      workspace: ws,
      projectDir: ws.dirPath,
      episodeId,
      prevShotId: shot15.id,
      nextShotId: shot16.id,
      placement: "replace_next",
      candidateMediaPath: imp.candidate!.mediaPath!,
      candidateDurationSec: imp.candidate!.durationSec,
      keepOriginalAudio: false,
    });
    expect(uncheckPrev.ok, uncheckPrev.message).toBe(true);
    const out = await runMediaBinary(ffmpegPath, [
      "-hide_banner", "-ss", "2.1", "-t", "1.4", "-i", path.join(ws.dirPath, uncheckPrev.candidateMediaPath!),
      "-af", "bandpass=f=1760:width_type=h:w=120,volumedetect", "-f", "null", "-",
    ]);
    expect(Number(/mean_volume:\s*([-\d.]+)/.exec(out.stderr)?.[1])).toBeGreaterThan(-38);
  }
}

export function expectMixedEndingCoverage(originalProposal: DirectorProposal) {
  const sameParagraphEnding = "沈叔低声说：“谢谢。”那艘末班渡船终于隐没在漆黑的江面雨幕之中。";
  const lastScene = originalProposal.scenes.at(-1)!;
  const covered = {
    ...originalProposal,
    scenes: [{ ...lastScene, shots: [lastScene.shots[1]!, lastScene.shots.at(-1)!] }],
  };
  expect(evaluateDirectorProposalGrounding(covered, sameParagraphEnding).endingCovered).toBe(true);

  // 3-shot ending split (spoken "谢谢。" in Shot N-2, silent action in Shot N-1, "渡船驶入雨幕" in Shot N) -> must NOT false-alarm!
  const threeShotEnding = {
    ...originalProposal,
    scenes: [{ ...lastScene, shots: [lastScene.shots[1]!, lastScene.shots[3]!, lastScene.shots.at(-1)!] }],
  };
  expect(evaluateDirectorProposalGrounding(threeShotEnding, sameParagraphEnding).endingCovered).toBe(true);

  // Non-dialogue sign quote appearing AFTER the spoken quote must NOT truncate visual action checking
  const signQuoteEnding = "沈叔低声说：“谢谢。”渡船缓缓驶过「老渡口」木牌，隐没在漆黑的江面雨幕之中。";
  expect(evaluateDirectorProposalGrounding(covered, signQuoteEnding).endingCovered).toBe(true);

  // Missing departure shot -> endingCovered = false
  const incomplete = { ...covered, scenes: [{ ...lastScene, shots: [lastScene.shots[1]!] }] };
  expect(evaluateDirectorProposalGrounding(incomplete, sameParagraphEnding).endingCovered).toBe(false);
  expect(evaluateDirectorProposalGrounding(incomplete, signQuoteEnding).endingCovered).toBe(false);

  // Unquoted indirect speech + action ("沈叔说谢谢，渡船消失在雨幕里。")
  const unquotedEnding = "沈叔说谢谢，渡船消失在雨幕里。";
  expect(evaluateDirectorProposalGrounding(covered, unquotedEnding).endingCovered).toBe(true);
  expect(evaluateDirectorProposalGrounding(incomplete, unquotedEnding).endingCovered).toBe(false);

  // Caption-only (subtitle filled, dialogue empty) -> does NOT count as spoken dialogue!
  const captionOnly = {
    ...covered,
    scenes: covered.scenes.map((sc) => ({
      ...sc,
      shots: sc.shots.map((shot) => ({ ...shot, dialogue: "", subtitle: shot.dialogue })),
    })),
  };
  expect(evaluateDirectorProposalGrounding(captionOnly, sameParagraphEnding).endingCovered).toBe(false);
  expect(evaluateDirectorProposalGrounding(captionOnly, unquotedEnding).endingCovered).toBe(false);

  // Negated / opposite action in last shot ("渡船没有驶入雨幕，停在码头") MUST fail even if dialogue shot mentions ferry/rain!
  const commaIndirectEnding = "沈叔低声说，谢谢。渡船驶入雨幕。";
  const negatedEnding = {
    ...covered,
    scenes: [{
      ...lastScene,
      shots: [
        { ...lastScene.shots[1]!, visualPrompt: "雨幕中沈叔在渡船甲板低头道谢" },
        { ...lastScene.shots.at(-1)!, visualPrompt: "渡船没有驶入雨幕，停在码头，灯火微亮" },
      ],
    }],
  };
  expect(evaluateDirectorProposalGrounding(negatedEnding, sameParagraphEnding).endingCovered).toBe(false);
  expect(evaluateDirectorProposalGrounding(negatedEnding, commaIndirectEnding).endingCovered).toBe(false);

  // Title-only departure evidence ("镜 05 · 渡船驶入雨幕" while visualPrompt says something else) MUST fail!
  const titleOnlyEnding = {
    ...covered,
    scenes: [{
      ...lastScene,
      shots: [
        { ...lastScene.shots[1]!, visualPrompt: "沈叔接过铜钥匙低声道谢" },
        { ...lastScene.shots.at(-1)!, title: "镜 05 · 渡船驶入雨幕", visualPrompt: "沈叔站在雨棚下默默收拾绳索" },
      ],
    }],
  };
  expect(evaluateDirectorProposalGrounding(titleOnlyEnding, commaIndirectEnding).endingCovered).toBe(false);
  expect(evaluateDirectorProposalGrounding(titleOnlyEnding, sameParagraphEnding).endingCovered).toBe(false);

  // Comma-separated unquoted indirect speech + departure ("沈叔低声说，谢谢。渡船驶入雨幕。") MUST pass with full coverage!
  const commaRes = evaluateDirectorProposalGrounding(covered, commaIndirectEnding);
  expect(commaRes.endingCovered).toBe(true);
  expect(commaRes.missingDialogues).toEqual([]);
  expect(commaRes.ok).toBe(true);
  expect(evaluateDirectorProposalGrounding(incomplete, commaIndirectEnding).endingCovered).toBe(false);

  // Preserve both positive cases: direct departure ("渡船驶入雨幕") & passing quoted sign ("驶过「老渡口」木牌")
  const signOnlySentence = "沈叔低声说：“谢谢。”渡船缓缓驶过「老渡口」木牌。";
  const signCovered = {
    ...covered,
    scenes: [{
      ...lastScene,
      shots: [lastScene.shots[1]!, { ...lastScene.shots.at(-1)!, visualPrompt: "远景，渡船缓缓驶过「老渡口」木牌离开" }],
    }],
  };
  expect(evaluateDirectorProposalGrounding(signCovered, signOnlySentence).endingCovered).toBe(true);
}
