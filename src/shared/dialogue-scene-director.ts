import { resolveShotTrimWindow } from "./media-selection";
import { resolveShotContinuityPlan } from "./shot-seam-helpers";
import type { ProjectWorkspace, Shot } from "./types/domain";

export type DialogueDirectorIssueKind =
  | "dual_onscreen_ambiguous_speaker"
  | "eyeline_mismatch"
  | "missing_reaction_cutaway"
  | "jcut_rhythm_opportunity";

export type DialogueDirectorIssue = {
  id: string;
  kind: DialogueDirectorIssueKind;
  severity: "warn" | "info";
  shotId: string;
  shotIndex: number;
  shotTitle: string;
  message: string;
  suggestion: string;
  recommendedJcutSec?: number;
};

function parseHorizontalFacing(raw: string | undefined): "left" | "right" | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (/右|right|朝右|向右/.test(s)) return "right";
  if (/左|left|朝左|向左/.test(s)) return "left";
  return null;
}

function resolveShotSpeakerFacing(workspace: ProjectWorkspace, shot: Shot): "left" | "right" | null {
  const plan = resolveShotContinuityPlan(shot);
  const chars = plan?.continuityIn?.characters ?? [];
  const speakerName = shot.speaker.trim();
  if (chars.length > 0) {
    const matched = speakerName
      ? chars.find((c) => c.characterName.trim() === speakerName)
      : chars[0];
    const dir = parseHorizontalFacing(matched?.facing);
    if (dir) return dir;
  }
  // Fallback to explicit text facing in visualPrompt ("朝右看", "看向画面左侧")
  if (/(?:朝右|向右看|看向右侧|画右)/.test(shot.visualPrompt)) return "right";
  if (/(?:朝左|向左看|看向左侧|画左)/.test(shot.visualPrompt)) return "left";
  // Fallback to spatialBlocking actor yaw when exactly 1 speaker actor is positioned
  if (shot.spatialBlocking?.actors?.length && shot.speakerAssetId) {
    const speakerActor = shot.spatialBlocking.actors.find((a) => a.assetId === shot.speakerAssetId);
    const otherActor = shot.spatialBlocking.actors.find((a) => a.assetId !== shot.speakerAssetId);
    if (speakerActor && otherActor && Math.abs(otherActor.startPos[0] - speakerActor.startPos[0]) >= 0.3) {
      return otherActor.startPos[0] > speakerActor.startPos[0] ? "right" : "left";
    }
  }
  void workspace;
  return null;
}

/**
 * Deterministic Two-Person Dialogue Director Engine (v3.2 P0-3):
 * Inspects dialogue scenes for speaker/listener mouth ambiguity, shot/reverse-shot eyeline
 * clashes, long unbroken speaker streaks missing listener reaction cutaways, and J-Cut rhythm
 * opportunities — zero tokens, zero side effects.
 */
export function evaluateTwoPersonDialogueScene(
  workspace: ProjectWorkspace,
  episodeId: string | null,
): DialogueDirectorIssue[] {
  const effectiveEpId = episodeId ?? workspace.episodes[0]?.id ?? "";
  const epShots = workspace.shots
    .filter((s) => s.episodeId === effectiveEpId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  if (epShots.length === 0) return [];

  const issues: DialogueDirectorIssue[] = [];
  const shotsByScene = new Map<string, Array<{ shot: Shot; epIndex: number }>>();
  epShots.forEach((shot, idx) => {
    const list = shotsByScene.get(shot.sceneId) ?? [];
    list.push({ shot, epIndex: idx + 1 });
    shotsByScene.set(shot.sceneId, list);
  });

  for (const sceneEntries of shotsByScene.values()) {
    const distinctParticipants = new Set<string>();
    let spokenShotsInScene = 0;
    for (const { shot } of sceneEntries) {
      for (const id of shot.characterAssetIds) distinctParticipants.add(id);
      if (shot.speakerAssetId) distinctParticipants.add(shot.speakerAssetId);
      if (shot.dialogue.trim()) spokenShotsInScene += 1;
    }
    const isDialogueScene = spokenShotsInScene >= 2 && distinctParticipants.size >= 2;

    let streakSpeaker = "";
    let streakCount = 0;
    let streakSec = 0;

    for (let i = 0; i < sceneEntries.length; i += 1) {
      const { shot, epIndex } = sceneEntries[i]!;
      const hasDialogue = Boolean(shot.dialogue.trim());
      const speakerKey = (shot.speakerAssetId || shot.speaker.trim()).toLowerCase();
      const dur = Math.max(1, resolveShotTrimWindow(shot).effectiveDurationSec);

      // 1. Two+ visible characters on screen with dialogue but no bound speakerAssetId (risk of dual lip-flap)
      if (
        hasDialogue &&
        shot.characterAssetIds.length >= 2 &&
        !shot.speakerAssetId &&
        shot.audioMode !== "tts_dub" &&
        shot.audioMode !== "ambient_plus_vo"
      ) {
        issues.push({
          id: `dlg_dual_spk_${shot.id}`,
          kind: "dual_onscreen_ambiguous_speaker",
          severity: "warn",
          shotId: shot.id,
          shotIndex: epIndex,
          shotTitle: shot.title,
          message: "双人同画有对白但未绑定具体说话人资产 ID，生视频易出现两人同时乱张嘴",
          suggestion: "明确指定说话人角色（确保非说话人闭口），或拆成过肩正反打单人镜",
        });
      }

      if (!isDialogueScene) continue;

      if (i > 0) {
        const prev = sceneEntries[i - 1]!.shot;
        const prevSpeaker = (prev.speakerAssetId || prev.speaker.trim()).toLowerCase();
        const speakerSwitched = Boolean(
          hasDialogue && prev.dialogue.trim() && speakerKey && prevSpeaker && speakerKey !== prevSpeaker,
        );

        // 2. Shot / Reverse-Shot eyeline mismatch (both facing same screen direction across speaker switch)
        if (speakerSwitched) {
          const prevFacing = resolveShotSpeakerFacing(workspace, prev);
          const curFacing = resolveShotSpeakerFacing(workspace, shot);
          if (prevFacing && curFacing && prevFacing === curFacing) {
            const dirLabel = curFacing === "right" ? "向右" : "向左";
            issues.push({
              id: `dlg_eyeline_${shot.id}`,
              kind: "eyeline_mismatch",
              severity: "warn",
              shotId: shot.id,
              shotIndex: epIndex,
              shotTitle: shot.title,
              message: `双人正反打视线同向（与上镜均「${dirLabel}」看），剪在一起无法形成面对面对望`,
              suggestion: `将本镜说话人朝向改为「${curFacing === "right" ? "向左" : "向右"}」，或在 3D 沙盘保持同侧 180° 轴线机位`,
            });
          }

          // 4. J-Cut rhythm suggestion across hard-cut speaker switches
          const isHardCut = !prev.seamTransitionType || prev.seamTransitionType === "cut";
          if (isHardCut && Math.abs(shot.audioJcutSec ?? 0) < 0.05) {
            issues.push({
              id: `dlg_jcut_${shot.id}`,
              kind: "jcut_rhythm_opportunity",
              severity: "info",
              shotId: shot.id,
              shotIndex: epIndex,
              shotTitle: shot.title,
              message: "双人切换说话人采用硬切且音画齐头，易显得像两段各自念稿的拼贴",
              suggestion: "建议应用 -0.35s J-Cut（后镜台词提前 0.35 秒入声，画面留在听者反应上再切）",
              recommendedJcutSec: -0.35,
            });
          }
        }
      }

      // 3. Long unbroken single-speaker streak missing listener reaction shot
      if (hasDialogue && speakerKey) {
        if (speakerKey === streakSpeaker) {
          streakCount += 1;
          streakSec += dur;
        } else {
          streakSpeaker = speakerKey;
          streakCount = 1;
          streakSec = dur;
        }
        if (streakCount === 3 && streakSec >= 10) {
          issues.push({
            id: `dlg_reaction_${shot.id}`,
            kind: "missing_reaction_cutaway",
            severity: "info",
            shotId: shot.id,
            shotIndex: epIndex,
            shotTitle: shot.title,
            message: `同一角色「${shot.speaker || "说话人"}」连续 ${streakCount} 镜（约 ${streakSec.toFixed(0)}s）未切听者反应镜`,
            suggestion: "建议在台词转折处插入 1 镜闭口听者反应特写，拉高对手戏张力",
          });
        }
      } else {
        streakSpeaker = "";
        streakCount = 0;
        streakSec = 0;
      }
    }
  }

  return issues;
}
