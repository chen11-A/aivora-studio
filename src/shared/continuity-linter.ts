import { resolveShotContinuityPlan } from "./shot-seam-helpers";
import type { Shot } from "./types/domain";
import type { ShotContinuitySnapshot } from "./types/continuity";

export type ContinuityLintSeverity = "warning" | "info";

export type ContinuityLintIssue = {
  code:
    | "PROP_HAND_TELEPORT"
    | "POSE_REGRESSION"
    | "REPEATED_COMPLETED_ACTION"
    | "STATIC_MONOLOGUE_STREAK"
    | "STYLE_3D_FLAT_CLOSEUP"
    | "LONG_SINGLE_LINE"
    | "DEAD_STARE_NEGATIVE_PROMPT"
    | "TTS_TAG_CONFLICT"
    | "TTS_TAG_TRAILING"
    | "TTS_LITERAL_HEHE";
  severity: ContinuityLintSeverity;
  shotId: string;
  shotTitle: string;
  message: string;
  suggestion: string;
};

const CONTRADICTORY_TAG_PAIRS: ReadonlyArray<[RegExp, RegExp, string]> = [
  [/\[whispers?\]|\[whispering\]/i, /\[shouts?\]|\[shouting\]|\[screaming\]/i, "耳语与嘶吼"],
  [/\[calm\]|\[soft tone\]/i, /\[angry\]|\[furious\]/i, "平静与暴怒"],
  [/\[sad\]|\[crying\]|\[sobbing\]/i, /\[laughs?\]|\[laughing\]|\[excited\]/i, "哭泣与大笑"],
];

const COMPLETED_ACTION_PATTERNS: ReadonlyArray<{ verb: string; doneRe: RegExp; redoRe: RegExp }> = [
  { verb: "锁门", doneRe: /(?:锁好了?门|门已锁|反锁(?:了|住)?门|落锁)/, redoRe: /(?:去锁门|伸手锁门|再次锁门|反锁房门)/ },
  { verb: "拔剑", doneRe: /(?:已?拔出(?:了)?(?:长)?剑|长剑出鞘|拔剑出鞘)/, redoRe: /(?:拔剑出鞘|抽出(?:了)?长剑|重新拔剑)/ },
  { verb: "倒下", doneRe: /(?:倒地|昏迷倒地|跌坐在地|跪倒)/, redoRe: /(?:站立|伫立|大步走来)/ },
];

/**
 * Checks emotional / paralinguistic stage tags in dialogue text so TTS engines
 * never receive contradictory instructions, trailing tags, or robotic literal "呵呵".
 */
export function lintDialogueVoiceTags(dialogue: string): Array<{
  code: "TTS_TAG_CONFLICT" | "TTS_TAG_TRAILING" | "TTS_LITERAL_HEHE";
  message: string;
  suggestion: string;
}> {
  const issues: Array<{
    code: "TTS_TAG_CONFLICT" | "TTS_TAG_TRAILING" | "TTS_LITERAL_HEHE";
    message: string;
    suggestion: string;
  }> = [];
  const text = dialogue.trim();
  if (!text) return issues;

  for (const [a, b, label] of CONTRADICTORY_TAG_PAIRS) {
    if (a.test(text) && b.test(text)) {
      issues.push({
        code: "TTS_TAG_CONFLICT",
        message: `台词同时包含互斥情绪标签（${label}），易导致配音破音或撕裂。`,
        suggestion: "拆成两句或只保留同一能量方向的情绪标签（如 [nervous] [whispers]）。",
      });
    }
  }
  const trailingTag = /\[(?:sighs?|exhales?|gasps?|laughs?|whispers?|crying|sobbing|snorts?|scoffing)\]\s*[。！？!?.]*$/i;
  if (trailingTag.test(text) && text.replace(/\[[^\]]+\]/g, "").trim().length > 0) {
    issues.push({
      code: "TTS_TAG_TRAILING",
      message: "副语言情绪标签放在句尾，容易污染下一句或无法触发当前句气口。",
      suggestion: "前置染色原则：把 [sighs]/[whispers] 挪到受影响词句的正前方。",
    });
  }
  if (/^\s*["“「]?\s*(?:呵呵|嘿嘿)[，,。！？!?.…]/.test(text) && !/\[(?:sneer|scoff|snort|chuckle|laugh)/i.test(text)) {
    issues.push({
      code: "TTS_LITERAL_HEHE",
      message: "直接写「呵呵/嘿嘿」容易被 TTS 逐字念成呆板拼音。",
      suggestion: "改用标签 + 鼻音气口引导，例如「[sarcastic] [snorts] 呵……」。",
    });
  }
  return issues;
}

/**
 * Zero-token deterministic pre-generation linter covering continuity handoffs,
 * dialogue pacing, 3D CG flat-closeup ban, and TTS tag hygiene.
 */
export function runZeroTokenContinuityLint(params: {
  shots: Shot[];
  stylePreset?: string;
}): ContinuityLintIssue[] {
  const { shots, stylePreset = "" } = params;
  const issues: ContinuityLintIssue[] = [];
  const is3dStyle = /3d|cg|半写实|仿真人|ue5|虚幻/i.test(stylePreset);

  let prevShot: Shot | null = null;
  let sameSpeakerStreak = 0;
  let prevSpeaker = "";

  for (const shot of shots) {
    const prompt = shot.visualPrompt ?? "";
    const dlg = shot.dialogue ?? "";
    const cleanSpeaker = (shot.speaker ?? "").trim();

    // 1. Cross-shot prop hand teleportation & pose regression via continuity snapshots
    const prevOut: ShotContinuitySnapshot | null = resolveShotContinuityPlan(prevShot)?.continuityOut ?? null;
    const currIn: ShotContinuitySnapshot | null = resolveShotContinuityPlan(shot)?.continuityIn ?? null;
    if (prevShot && prevShot.sceneId === shot.sceneId && prevOut && currIn) {
      const allowedText = (shot.performanceSheet?.allowedChanges ?? [])
        .map((c) => `${c.kind} ${c.propName ?? ""} ${c.summary}`)
        .join(" ");
      for (const prevProp of prevOut.propHolders ?? []) {
        const nextProp = (currIn.propHolders ?? []).find((p) => p.propName === prevProp.propName);
        if (!nextProp) continue;
        const prevTag = `${prevProp.holder}:${prevProp.hand ?? "unknown"}`;
        const nextTag = `${nextProp.holder}:${nextProp.hand ?? "unknown"}`;
        if (
          prevTag !== nextTag &&
          prevProp.holder !== "unknown" &&
          nextProp.holder !== "unknown" &&
          !allowedText.includes(prevProp.propName) &&
          !/交接|递|接过|换手|夺/.test(prompt)
        ) {
          issues.push({
            code: "PROP_HAND_TELEPORT",
            severity: "warning",
            shotId: shot.id,
            shotTitle: shot.title,
            message: `道具「${prevProp.propName}」在上一镜出镜时为「${prevTag}」，本镜进镜突变为「${nextTag}」且无交接描述。`,
            suggestion: "补充交接/换手动作或统一左右手持物字段。",
          });
        }
      }
      for (const prevChar of prevOut.characters ?? []) {
        const nextChar = (currIn.characters ?? []).find((c) => c.characterName === prevChar.characterName);
        if (
          prevChar.posture &&
          nextChar?.posture &&
          prevChar.posture !== nextChar.posture &&
          /(?:倒地|昏迷|跪)/.test(prevChar.posture) &&
          /(?:站|立|走)/.test(nextChar.posture) &&
          !/起身|扶起|爬起|站起|跃起/.test(prompt)
        ) {
          issues.push({
            code: "POSE_REGRESSION",
            severity: "warning",
            shotId: shot.id,
            shotTitle: shot.title,
            message: `角色「${prevChar.characterName}」上镜出镜姿态「${prevChar.posture}」，本镜突变为「${nextChar.posture}」，疑似姿态回退。`,
            suggestion: "增加起身/扶起过渡动作或修正进镜姿态。",
          });
        }
      }
    }

    // 2. Repeated completed action detection within same scene
    if (prevShot && prevShot.sceneId === shot.sceneId) {
      const prevPrompt = prevShot.visualPrompt ?? "";
      for (const rule of COMPLETED_ACTION_PATTERNS) {
        if (rule.doneRe.test(prevPrompt) && rule.redoRe.test(prompt) && !/起身|站起|扶起/.test(prompt)) {
          issues.push({
            code: "REPEATED_COMPLETED_ACTION",
            severity: "info",
            shotId: shot.id,
            shotTitle: shot.title,
            message: `同场上一镜已完成「${rule.verb}」状态变化，本镜提示词再次描写对应动作。`,
            suggestion: "确认是否为状态冲突或重复演，必要时改为承接后续结果动作。",
          });
        }
      }
    }

    // 3. Consecutive static talking monologue streak (C27d)
    if (cleanSpeaker && cleanSpeaker !== "旁白" && dlg.trim()) {
      if (cleanSpeaker === prevSpeaker && shot.scale === prevShot?.scale && shot.cameraMove === "固定") {
        sameSpeakerStreak += 1;
      } else {
        sameSpeakerStreak = 1;
      }
      prevSpeaker = cleanSpeaker;
      if (sameSpeakerStreak >= 2) {
        issues.push({
          code: "STATIC_MONOLOGUE_STREAK",
          severity: "info",
          shotId: shot.id,
          shotTitle: shot.title,
          message: `「${cleanSpeaker}」连续 ${sameSpeakerStreak} 镜同景别固定机位站桩说话，易显呆板。`,
          suggestion: "建议切换景别/30°以上机位角度，或中间插入听者微表情反应镜（画外音延续）。",
        });
      }
    } else {
      sameSpeakerStreak = 0;
      prevSpeaker = "";
    }

    // 4. Long single dialogue line (>22 chars) recommending 3-beat split
    const pureLine = dlg.replace(/\[[^\]]+\]/g, "").trim();
    if ((!shot.dialogueTurns || shot.dialogueTurns.length <= 1) && pureLine.length > 22) {
      issues.push({
        code: "LONG_SINGLE_LINE",
        severity: "info",
        shotId: shot.id,
        shotTitle: shot.title,
        message: `单镜台词达 ${pureLine.length} 字（超过视频模型单口黄金稳定窗），易拖沓或崩口型。`,
        suggestion: "建议三段拆镜：①说话人起手(2.5s) → ②听者变脸反应镜(2s·画外音延续) → ③说话人重音收尾(2s)。",
      });
    }

    // 5. 3D CG flat frontal close-up ban
    if (is3dStyle && shot.scale === "特写" && /正面|平视/.test(prompt) && !/侧|45°|俯|仰|过肩/.test(prompt)) {
      issues.push({
        code: "STYLE_3D_FLAT_CLOSEUP",
        severity: "info",
        shotId: shot.id,
        shotTitle: shot.title,
        message: "3D/半写实画风下「正面平视面部特写」易显塑料感与恐怖谷。",
        suggestion: "改为侧 45° 三分之四脸、微俯/微仰机位或加前景虚化遮挡。",
      });
    }

    // 6. Negative "not looking at camera" prompt trap
    if (/(?:不看镜头|不要看镜头|别看镜头|not looking at (?:the )?camera|don't look at camera)/i.test(prompt)) {
      issues.push({
        code: "DEAD_STARE_NEGATIVE_PROMPT",
        severity: "warning",
        shotId: shot.id,
        shotTitle: shot.title,
        message: "提示词含否定词「不看镜头/not looking at camera」，扩散模型反而会激活看镜头！",
        suggestion: "改用正向视线落点描述，如「目光微偏看向画框右侧画外对手」。",
      });
    }

    // 7. TTS emotional stage tag hygiene
    for (const tagIssue of lintDialogueVoiceTags(dlg)) {
      issues.push({
        code: tagIssue.code,
        severity: tagIssue.code === "TTS_TAG_CONFLICT" ? "warning" : "info",
        shotId: shot.id,
        shotTitle: shot.title,
        message: tagIssue.message,
        suggestion: tagIssue.suggestion,
      });
    }

    prevShot = shot;
  }

  return issues;
}
