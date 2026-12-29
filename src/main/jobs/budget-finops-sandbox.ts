import type {
  EpisodeFinOpsSandbox,
  ShotFunnelTier,
} from "../../shared/types/budget";
import type { VideoPlanMode } from "../../shared/types/domain";
import type { SqliteDriver } from "../storage/sqlite-driver";
import { getProjectBudgetSummary } from "./budget-ledger";
import { quotePaidAction } from "./budget-pricing";

type SandboxShotRow = {
  id: string;
  duration_sec: number;
  dialogue: string;
  key_beat: number;
  video_plan_mode: string;
};

export function classifyShotFinOpsTier(input: {
  videoPlanMode: VideoPlanMode | string;
  keyBeat: boolean;
  dialogue: string;
  durationSec: number;
}): "S" | "A" | "B" {
  if (input.videoPlanMode === "still_motion" || input.videoPlanMode === "skip") {
    return "B";
  }
  const dialogueLen = input.dialogue.trim().length;
  const dur = Math.max(1, input.durationSec || 3);
  const charsPerSec = dialogueLen / dur;
  if (input.keyBeat || dialogueLen >= 30 || charsPerSec >= 8) {
    return "S";
  }
  return "A";
}

function estimateShotCostBand(input: {
  tier: "S" | "A" | "B";
  videoPlanMode: string;
  durationSec: number;
  hasDialogue: boolean;
}): { low: number; mid: number; high: number } {
  const dur = Math.max(1, input.durationSec || 3);
  const speechCents = input.hasDialogue ? quotePaidAction({ kind: "speech" }).quotedCents : 0;
  const imageStdCents = quotePaidAction({ kind: "image" }).quotedCents;

  if (input.tier === "B") {
    if (input.videoPlanMode === "skip") {
      return { low: 0, mid: 0, high: 0 };
    }
    return {
      low: 0,
      mid: imageStdCents,
      high: imageStdCents + speechCents,
    };
  }

  if (input.tier === "A") {
    const low =
      quotePaidAction({ kind: "video", durationSec: dur, modelId: "comfy", resolution: "720p" }).quotedCents +
      imageStdCents +
      speechCents;
    const mid =
      quotePaidAction({ kind: "video", durationSec: dur, modelId: "standard", resolution: "720p" }).quotedCents +
      imageStdCents +
      speechCents;
    const high =
      quotePaidAction({ kind: "video", durationSec: dur, modelId: "kling-v3", resolution: "720p" }).quotedCents +
      imageStdCents +
      speechCents;
    return { low, mid, high };
  }

  const imageHighCents = quotePaidAction({ kind: "image", resolution: "2k" }).quotedCents;
  const low =
    quotePaidAction({ kind: "video", durationSec: dur, modelId: "kling-v3", resolution: "720p" }).quotedCents +
    imageStdCents +
    speechCents;
  const mid =
    quotePaidAction({ kind: "video", durationSec: dur, modelId: "kling-v3", resolution: "1080p" }).quotedCents +
    imageStdCents +
    speechCents;
  const high =
    quotePaidAction({ kind: "video", durationSec: dur, modelId: "veo-3", resolution: "1080p" }).quotedCents +
    imageHighCents +
    speechCents;
  return { low, mid, high };
}

/**
 * Estimates S/A/B funnel cost bands (`low` / `mid` / `high`) for an episode
 * based on each shot's `videoPlanMode`, `keyBeat`, and dialogue density,
 * cross-checked against project budget cap and `hardFreeze` status.
 */
export function estimateEpisodeFinOpsSandbox(
  db: SqliteDriver,
  projectId: string,
  episodeId: string,
): EpisodeFinOpsSandbox {
  const rows = db.all<SandboxShotRow>(
    `SELECT s.id, s.duration_sec, s.dialogue, s.key_beat, s.video_plan_mode
     FROM shots s
     JOIN episodes e ON e.id = s.episode_id
     WHERE e.project_id = ? AND s.episode_id = ?
     ORDER BY s.order_index ASC, s.id ASC`,
    projectId,
    episodeId,
  );

  let sCount = 0;
  let aCount = 0;
  let bCount = 0;
  let sMid = 0;
  let aMid = 0;
  let bMid = 0;
  let estimatedLowCents = 0;
  let estimatedMidCents = 0;
  let estimatedHighCents = 0;

  for (const row of rows) {
    const durationSec = Number(row.duration_sec ?? 3);
    const dialogue = String(row.dialogue ?? "");
    const keyBeat = Number(row.key_beat ?? 0) === 1;
    const videoPlanMode = String(row.video_plan_mode ?? "paid_video");

    const tier = classifyShotFinOpsTier({
      videoPlanMode,
      keyBeat,
      dialogue,
      durationSec,
    });
    const band = estimateShotCostBand({
      tier,
      videoPlanMode,
      durationSec,
      hasDialogue: dialogue.trim().length > 0,
    });

    estimatedLowCents += band.low;
    estimatedMidCents += band.mid;
    estimatedHighCents += band.high;

    if (tier === "S") {
      sCount += 1;
      sMid += band.mid;
    } else if (tier === "A") {
      aCount += 1;
      aMid += band.mid;
    } else {
      bCount += 1;
      bMid += band.mid;
    }
  }

  const tiers: ShotFunnelTier[] = [
    { tier: "S", count: sCount, estimatedCents: sMid, label: "S 级精选高精视频" },
    { tier: "A", count: aCount, estimatedCents: aMid, label: "A 级常规视频生成" },
    { tier: "B", count: bCount, estimatedCents: bMid, label: "B 级极速本地/静态动效" },
  ];

  const summary = getProjectBudgetSummary(db, projectId);
  const overBudget =
    (summary.hardFreeze && estimatedMidCents > 0) ||
    (summary.remainingCents !== null && estimatedMidCents > summary.remainingCents);

  return {
    projectId,
    episodeId,
    totalShots: rows.length,
    tiers,
    estimatedLowCents,
    estimatedMidCents,
    estimatedHighCents,
    maxBudgetCents: summary.maxBudgetCents,
    hardFreeze: summary.hardFreeze,
    remainingCents: summary.remainingCents,
    overBudget,
  };
}
