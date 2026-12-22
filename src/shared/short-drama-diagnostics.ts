import type { Shot } from "./types/domain";

export type ShortDramaDiagnosticSeverity = "warn" | "info" | "ok";

export type ShortDramaDiagnosticItem = {
  code:
    | "HOOK_3S_PASS"
    | "HOOK_3S_SLOW"
    | "HOOK_3S_BANNED_OPENING"
    | "PAYWALL_CADENCE"
    | "CLIFFHANGER_MISSING"
    | "CLIFFHANGER_PASS"
    | "PACING_DEAD_ZONE";
  severity: ShortDramaDiagnosticSeverity;
  message: string;
  suggestion: string;
};

export type EpisodeBeatDiagnostic = {
  totalDurationSec: number;
  hookShotSec: number;
  keyBeatPositionsSec: number[];
  longestGapWithoutBeatSec: number;
  items: ShortDramaDiagnosticItem[];
};

const BANNED_SLOW_OPENING_RE = /(?:拉(?:开)?窗帘|缓缓醒来|起床洗漱|慢慢喝(?:水|咖啡)|倒水|介绍背景|多年前)/;
const HOOK_CONFLICT_RE = /(?:啪|碎|血|刀|剑|撞|摔|砸|撕|吼|惊|跪|抓|推|甩|巴掌|曝光|背叛|死|危险|质问|滚|闭嘴|你竟然|离婚|婚约|退婚|毒)/;
const CLIFFHANGER_RE = /(?:门突然|脚步声|电话响|瞳孔骤缩|亮出|转身|真相|却看见|竟是|冷笑|倒计时|来不及|下一秒|突然|！|\?|？|—)/;

/**
 * Evaluates a vertical/short-drama episode against 2026 industry retention rules:
 * - Golden first 3s conflict hook & banned slow openings
 * - Beat density (target conflict/twist every 15–30s, flag >35s dead zones)
 * - Episode ending cliffhanger / paywall hook readiness
 */
export function analyzeShortDramaEpisodeBeats(shots: Shot[], episodeIndex = 0, totalEpisodes = 1): EpisodeBeatDiagnostic {
  if (shots.length === 0) {
    return {
      totalDurationSec: 0,
      hookShotSec: 0,
      keyBeatPositionsSec: [],
      longestGapWithoutBeatSec: 0,
      items: [
        {
          code: "HOOK_3S_SLOW",
          severity: "warn",
          message: "本集还没有镜头，无法诊断前 3 秒钩子与卡点节奏。",
          suggestion: "先通过导演拆镜生成分镜后再检视节奏。",
        },
      ],
    };
  }

  const ordered = [...shots].sort((a, b) => a.orderIndex - b.orderIndex);
  const items: ShortDramaDiagnosticItem[] = [];

  // 1. Golden first 3 seconds hook check
  const firstShot = ordered[0]!;
  const firstText = `${firstShot.title} ${firstShot.visualPrompt} ${firstShot.dialogue}`;
  const hookShotSec = firstShot.durationSec;

  if (BANNED_SLOW_OPENING_RE.test(firstText)) {
    items.push({
      code: "HOOK_3S_BANNED_OPENING",
      severity: "warn",
      message: `开场第 1 镜包含短剧低留存开局词（慢起居/倒水/大段背景交代）。`,
      suggestion: "建议改成「0.5s 强声响/突发冲突 + 当众施压或硬物证反差」开场。",
    });
  } else if (hookShotSec <= 4.0 && (HOOK_CONFLICT_RE.test(firstText) || firstShot.keyBeat)) {
    items.push({
      code: "HOOK_3S_PASS",
      severity: "ok",
      message: `黄金前 3 秒达标：第 1 镜时长 ${hookShotSec.toFixed(1)}s，具备强动作/冲突抓手。`,
      suggestion: "",
    });
  } else {
    items.push({
      code: "HOOK_3S_SLOW",
      severity: "info",
      message: `第 1 镜时长 ${hookShotSec.toFixed(1)}s，开场冲突钩子偏弱。`,
      suggestion: "短剧首镜建议压到 2–3.5s 并直接前置情绪反应或悬念物证。",
    });
  }

  // 2. Beat density timeline & dead-zone check
  let cursor = 0;
  const keyBeatPositionsSec: number[] = [];
  for (const s of ordered) {
    const txt = `${s.visualPrompt} ${s.dialogue}`;
    if (s.keyBeat || HOOK_CONFLICT_RE.test(txt)) {
      keyBeatPositionsSec.push(Number((cursor + s.durationSec * 0.5).toFixed(1)));
    }
    cursor += s.durationSec;
  }
  const totalDurationSec = Number(cursor.toFixed(1));
  let longestGap = 0;
  let prev = 0;
  for (const pos of keyBeatPositionsSec) {
    longestGap = Math.max(longestGap, pos - prev);
    prev = pos;
  }
  longestGap = Math.max(longestGap, totalDurationSec - prev);

  if (totalDurationSec >= 40 && longestGap > 35) {
    items.push({
      code: "PACING_DEAD_ZONE",
      severity: "warn",
      message: `存在长达 ${longestGap.toFixed(1)}s 的无爽点/无冲突空白区间，易触发划走。`,
      suggestion: "在平缓区每 15–30s 插入一次信息揭露、反问压迫或听者变脸反应镜。",
    });
  }

  // 3. Ending cliffhanger check
  const lastShot = ordered[ordered.length - 1]!;
  const lastText = `${lastShot.title} ${lastShot.visualPrompt} ${lastShot.dialogue}`;
  if (CLIFFHANGER_RE.test(lastText) || lastShot.keyBeat) {
    items.push({
      code: "CLIFFHANGER_PASS",
      severity: "ok",
      message: "集末已检测到悬念/转折卡点信号，适合承接下一集或引导续看。",
      suggestion: "",
    });
  } else {
    items.push({
      code: "CLIFFHANGER_MISSING",
      severity: "warn",
      message: "集末收尾偏平淡，缺少强悬念截断（Cliffhanger）。",
      suggestion: "建议截在亮牌前一秒、门突然被推开、来电打断或反派冷笑瞳孔特写。",
    });
  }

  // 4. Paywall position reminder (for multi-episode series)
  if (totalEpisodes >= 10) {
    const epNum = episodeIndex + 1;
    const isGoldenPaywall =
      (epNum >= 8 && epNum <= 12) ||
      (epNum >= 18 && epNum <= 25) ||
      (epNum >= 35 && epNum <= 45) ||
      (totalEpisodes - epNum >= 3 && totalEpisodes - epNum <= 5);
    if (isGoldenPaywall) {
      items.push({
        code: "PAYWALL_CADENCE",
        severity: "info",
        message: `第 ${epNum}/${totalEpisodes} 集处于微短剧黄金付费卡点窗口。`,
        suggestion: "确保本集结尾留强真悬念（禁止假悬念下集 10s 内草草化解），下集开头即刻兑现并抛新钩。",
      });
    }
  }

  return {
    totalDurationSec,
    hookShotSec,
    keyBeatPositionsSec,
    longestGapWithoutBeatSec: Number(longestGap.toFixed(1)),
    items,
  };
}
