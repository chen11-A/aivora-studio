import { evaluateTwoPersonDialogueScene } from "./dialogue-scene-director";
import { evaluateFirstLastFeasibility, formatFirstLastRecommendations } from "./first-last-feasibility";
import { isSvgPlaceholderPath, resolveShotTrimWindow } from "./media-selection";
import type { ProjectWorkspace } from "./types/domain";
import type { PreGenQcIssue, PreGenQcReport } from "./types/v22-workbench";

const ACTION_CLAUSE_SPLIT = /[，。；、！？,;.!?]+|\s*(?:随后|然后|接着|突然|紧接着|同时|再)\s*/;
const ACTION_VERB_RE = /转身|推门|拔剑|冲|扑|抬手|举|抓|摔|跑|跃|挥|踢|抱|拉|拍|砸|递|倒|落泪|冷笑|瞪|点头|摇头|起身|坐下|走近|后退|掀|扔|躲/;

/**
 * Counts distinct chronological visual beats in a shot (either from saved Performance Sheet
 * beats or action clauses in visualPrompt) to catch AI-video motion overload BEFORE paying compute.
 */
export function estimateShotActionBeatCount(visualPrompt: string, perfBeatCount: number): number {
  if (perfBeatCount > 0) return perfBeatCount;
  const clauses = visualPrompt
    .split(ACTION_CLAUSE_SPLIT)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  let activeClauses = 0;
  for (const c of clauses) {
    if (ACTION_VERB_RE.test(c)) activeClauses += 1;
  }
  return activeClauses;
}

/**
 * Deterministic pre-generation anti-crash QC (inspired by industrial short-drama rulebooks):
 * surfaces actionable warnings BEFORE burning image/video/TTS compute, without blocking edits.
 */
export function evaluateEpisodePreGenQc(
  workspace: ProjectWorkspace,
  episodeId: string | null,
): PreGenQcReport {
  const effectiveEpId = episodeId ?? workspace.episodes[0]?.id ?? "";
  const epShots = workspace.shots
    .filter((s) => s.episodeId === effectiveEpId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const issues: PreGenQcIssue[] = [];

  if (epShots.length === 0) {
    return {
      episodeId: effectiveEpId,
      totalShots: 0,
      warnCount: 0,
      infoCount: 0,
      issues: [],
      summary: "当前分集暂无镜头",
    };
  }

  const refAssets = workspace.assets.filter(
    (a) => (a.kind === "character" || a.kind === "scene" || a.kind === "prop") && a.name.trim().length >= 2,
  );

  let sameFramingRun = 1;
  for (let i = 0; i < epShots.length; i += 1) {
    const shot = epShots[i]!;
    const win = resolveShotTrimWindow(shot);
    const dur = Math.max(1, win.effectiveDurationSec);

    // 1. Action beat density overload (AI video morph/teleport risk)
    const perfBeats = shot.performanceSheet?.beats?.length ?? 0;
    const estBeats = estimateShotActionBeatCount(shot.visualPrompt, perfBeats);
    const maxSafeBeats = Math.max(2, Math.ceil(dur * 0.85));
    if (estBeats > maxSafeBeats) {
      issues.push({
        id: `pg_overload_${shot.id}`,
        severity: "warn",
        category: "action_overload",
        shotId: shot.id,
        shotIndex: i + 1,
        shotTitle: shot.title,
        message: `${dur}s 镜头包含约 ${estBeats} 个连续动作拍（建议 ≤ ${maxSafeBeats} 拍），生视频易出现瞬移或形变`,
        suggestion: "精简画面动作，拆分为两镜，或将本镜时长拉长并整理单镜表演单",
      });
    }

    // 2. Repeated identical scale + cameraMove across 3+ consecutive hard-cut shots
    if (i > 0) {
      const prev = epShots[i - 1]!;
      const hardCut = !prev.seamTransitionType || prev.seamTransitionType === "cut";
      if (hardCut && prev.scale === shot.scale && prev.cameraMove === shot.cameraMove) {
        sameFramingRun += 1;
      } else {
        sameFramingRun = 1;
      }
      if (sameFramingRun === 3) {
        issues.push({
          id: `pg_repeat_${shot.id}`,
          severity: "info",
          category: "repeated_framing",
          shotId: shot.id,
          shotIndex: i + 1,
          shotTitle: shot.title,
          message: `连续 3 镜使用相同景别「${shot.scale}」与运镜「${shot.cameraMove}」硬切，画面节奏易显单调或跳轴`,
          suggestion: "交替穿插特写/近景/中景或改用「缓推/横摇」拉开视觉变化",
        });
      }
    }

    // 3. Referenced character/scene/prop not locked or still placeholder SVG
    const textPool = `${shot.title} ${shot.visualPrompt}`;
    const unlockedNames: string[] = [];
    for (const asset of refAssets) {
      if (!textPool.includes(asset.name.trim())) continue;
      const missingRealRef = !asset.lockedRef || !asset.mediaPath || isSvgPlaceholderPath(asset.mediaPath);
      if (missingRealRef) unlockedNames.push(asset.name.trim());
    }
    if (unlockedNames.length > 0) {
      issues.push({
        id: `pg_ref_${shot.id}`,
        severity: "warn",
        category: "unlocked_asset_ref",
        shotId: shot.id,
        shotIndex: i + 1,
        shotTitle: shot.title,
        message: `提及的资产「${unlockedNames.slice(0, 3).join("、")}」尚未锁定真实定妆/三视图，直接生图易脸飘或换装`,
        suggestion: "先前往「角色场景」页补齐并锁定参考图（支持一键生成三视图提示词）",
      });
    }

    // 4. Dialogue length vs shot duration pre-check (before paying for TTS)
    const dlgChars = [...shot.dialogue.replace(/[\s，。！？、；：“”‘’,.!?;:'"-]/g, "")].length;
    if (dlgChars > Math.max(8, Math.round(dur * 6.8))) {
      issues.push({
        id: `pg_dlg_${shot.id}`,
        severity: "warn",
        category: "dialogue_duration_risk",
        shotId: shot.id,
        shotIndex: i + 1,
        shotTitle: shot.title,
        message: `本镜台词 ${dlgChars} 字，${dur}s 画面偏紧（约 ${(dlgChars / dur).toFixed(1)} 字/秒），配音后容易拖尾停帧`,
        suggestion: "精简台词至每 3 秒 ≤ 18 字，或提前调长本镜时长",
      });
    }

    // 4b. First-last bridging anti-crossfade feasibility check
    const fl = evaluateFirstLastFeasibility(workspace, shot);
    if (fl.applicable && fl.risk !== "low") {
      issues.push({
        id: `pg_fl_${shot.id}`,
        severity: fl.risk === "high" ? "warn" : "info",
        category: "first_last_crossfade_risk",
        shotId: shot.id,
        shotIndex: i + 1,
        shotTitle: shot.title,
        message: fl.reasons[0] ?? fl.summary,
        suggestion: `建议：${formatFirstLastRecommendations(fl.recommendations)}`,
      });
    }
  }

  // 4c. Two-person dialogue scene staging & rhythm checks (eyeline, speaker/listener, reaction, J-Cut)
  for (const dlgIssue of evaluateTwoPersonDialogueScene(workspace, effectiveEpId)) {
    issues.push({
      id: dlgIssue.id,
      severity: dlgIssue.severity,
      category: "dialogue_staging_risk",
      shotId: dlgIssue.shotId,
      shotIndex: dlgIssue.shotIndex,
      shotTitle: dlgIssue.shotTitle,
      message: dlgIssue.message,
      suggestion: dlgIssue.suggestion,
    });
  }

  // 5. Golden 3-second opening hook check on Shot 1
  const firstShot = epShots[0]!;
  const firstWin = resolveShotTrimWindow(firstShot);
  if (
    !firstShot.visualPrompt.trim() ||
    (firstWin.effectiveDurationSec >= 6 && firstShot.cameraMove === "固定" && !firstShot.dialogue.trim())
  ) {
    issues.push({
      id: `pg_open_${firstShot.id}`,
      severity: "info",
      category: "opening_hook",
      shotId: firstShot.id,
      shotIndex: 1,
      shotTitle: firstShot.title,
      message: "开场第 1 镜偏静/偏长，短剧黄金前 3 秒建议尽快给出画面动作或冲突台词",
      suggestion: "缩短第 1 镜至 2–4s，并加入缓推运镜或强钩子台词",
    });
  }

  // 6. Episode ending hook hint when >= 3 shots
  if (epShots.length >= 3) {
    const lastShot = epShots[epShots.length - 1]!;
    if (!lastShot.visualPrompt.trim() && !lastShot.dialogue.trim() && !lastShot.subtitle.trim()) {
      issues.push({
        id: `pg_end_${lastShot.id}`,
        severity: "info",
        category: "ending_hook",
        shotId: lastShot.id,
        shotIndex: epShots.length,
        shotTitle: lastShot.title,
        message: "本集尾镜尚未填写收尾画面或悬念台词",
        suggestion: "补充反转特写、定格金句或下集悬念钩子",
      });
    }
  }

  const warnCount = issues.filter((x) => x.severity === "warn").length;
  const infoCount = issues.filter((x) => x.severity === "info").length;
  const summary =
    issues.length === 0
      ? "生成前防崩体检全通（构图节奏、动作密度、首尾帧连续性、双人对白与参考锁定均合理）"
      : `发现 ${warnCount} 项防崩预警${infoCount > 0 ? ` · ${infoCount} 项节奏建议` : ""}（点击定位修复可少抽废卡）`;

  return {
    episodeId: effectiveEpId,
    totalShots: epShots.length,
    warnCount,
    infoCount,
    issues,
    summary,
  };
}
