import type { Asset, SpeakerStatus, VideoPlanMode } from "../../shared/types/domain";
import type { ScreenwriterProposedAsset } from "../../shared/types/story-pipeline";
import { extractScriptDialogueLines, isLikelyNonDialogueQuote } from "./director-grounding";

import {
  CHARACTER_ROSTER_HEADER_RE,
  isCreativeBriefOnly,
  isScriptMetadataLine,
  parseUnquotedSpeech,
} from "../../shared/story-intake";
import {
  ACTION_VERB_EMBEDDED_RE,
  KEY_BEAT_PATTERNS,
  LOCATION_SUFFIX_RE,
  NARRATIVE_ACTION_VERBS,
  NON_CHARACTER_META_HEADER_RE,
  NON_CHARACTER_WORDS,
  SPEECH_ACTION_SUFFIXES,
} from "./cast-lexicon";

export { LOCATION_SUFFIX_RE };

export function cleanExtractedLocationName(raw: string): string {
  return raw
    .replace(/^.*(?:既至|压在|落在|停在|立于|位于|来到|走进|踏入|站在|回到|穿过|离开|前往|进入|走出|望向|盯着|敲打着|打着|洒在|漫过|沿着|顺着|奔向|路过|经过|走过|砸在|去|到|往|从|在|至|于|与|和|[着了])/, "")
    .replace(/^(?:那家|这家|一座|一片|整个|半个|前方|远处|身后|脚下|头顶|过|的)+/, "")
    .replace(/^[\u4e00-\u9fa5]{1,5}的/, "")
    .trim();
}

export function stripStageParenthetical(raw: string): string {
  return raw.replace(/[（(][^）)]{0,24}[）)]/g, "").trim();
}

export function stripActionSpeechSuffix(raw: string): string {
  let text = stripStageParenthetical(raw).replace(/^[\s\u3000"'“”「」『』,，。！？!?：:；;—-]+/, "").trim();
  let changed = true;
  let guard = 0;
  while (changed && guard < 4) {
    changed = false;
    guard += 1;
    for (const suffix of SPEECH_ACTION_SUFFIXES) {
      if (text.length > suffix.length + 1 && text.endsWith(suffix)) {
        text = text.slice(0, -suffix.length).replace(/[地得着了一声微微轻轻缓缓冷冷淡淡又再]+$/, "").trim();
        changed = true;
        break;
      }
    }
  }
  return text.trim();
}

function cueHasSpeechActionVerb(cue: string): boolean {
  const clean = stripStageParenthetical(cue).trim();
  if (!clean) return false;
  return SPEECH_ACTION_SUFFIXES.some((s) => clean.endsWith(s) && clean.length > s.length + 1);
}

export function isValidCanonicalCharacterName(raw: string): boolean {
  const name = stripStageParenthetical(raw).trim();
  if (!name) return false;
  if (name === "旁白") return false;
  if (NON_CHARACTER_WORDS.has(name) || NON_CHARACTER_META_HEADER_RE.test(name)) return false;
  if (/^第[零一二三四五六七八九十百千万0-9]+[章回卷节篇场幕集]/.test(name)) return false;
  if (/[，。！？!?：:；;“”"'「」『』（）()\s\d]/.test(name)) return false;
  if (ACTION_VERB_EMBEDDED_RE.test(name)) return false;
  // Canonical Chinese character names are typically 2-4 CJK chars (e.g. 陆照, 沈砚, 许砺, 陈伯, 顾沉舟)
  if (/^[\u4e00-\u9fa5]{2,4}$/.test(name)) {
    if (/(的|了|着|过|在|把|被|向|朝|从|往|和|与|及|于)$/.test(name)) return false;
    if (/^(一|二|三|四|五|六|七|八|九|十|半|这|那|某|每|各|众|满|整)/.test(name) &&
        !/^[一二三四五六七八九十][\u4e00-\u9fa5]{1,2}(?:爷|叔|伯|嫂|姐|娘|哥)$/.test(name)) return false;
    if (/^(目光|眼神|神色|神情|脸色|面色|神态|语气|语调|嗓音|声音|嘴角|唇角|眉头|眉心|眼眶|眼底|瞳孔|指尖|指节|手背|掌心|袖口|心头|心里|心中|胸口|背影|脚步|雨声|风声|灯影|夜风|大雨|细雨)/.test(name)) return false;
    return true;
  }
  // Allow clean Latin/mixed names (e.g., "Alex", "Dr.Lin")
  if (/^[A-Za-z][A-Za-z0-9._-]{1,17}$/.test(name)) return true;
  return false;
}

export function isValidCanonicalSceneName(raw: string): boolean {
  const name = raw.trim();
  if (name.length < 2 || name.length > 16) return false;
  if (/^第[零一二三四五六七八九十百千万0-9]+[章回卷节篇场幕集]/.test(name)) return false;
  if (/[，。！？!?：:；;“”"'「」『』]/.test(name)) return false;
  if (/(?:着|了|会儿|敲打|正在|已经|不要|切记)/.test(name)) return false;
  return true;
}

export function extractKeyBeatKeywords(text: string): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const tokens: string[] = [];
  for (const { re } of KEY_BEAT_PATTERNS) {
    const m = re.exec(clean);
    if (m && (m[1] ?? m[0])) tokens.push(m[1] ?? m[0]);
  }
  return tokens;
}

export function detectKeyBeat(text: string): { keyBeat: boolean; reason: string } {
  const clean = text.trim();
  if (!clean) return { keyBeat: false, reason: "" };
  const hits: string[] = [];
  for (const { re, tag } of KEY_BEAT_PATTERNS) {
    const m = re.exec(clean);
    if (m) { hits.push(`${tag}「${m[1] ?? m[0]}」`); if (hits.length >= 2) break; }
  }
  return hits.length === 0 ? { keyBeat: false, reason: "" } : { keyBeat: true, reason: hits.join(" · ") };
}

const VISIBLE_MOTION_RE = /攀(?:爬|上)|翻上|迈入|走进|走入|踏入|退到|后退|暴退|倒退|跃起|纵身|腾空|闪身|侧身|跑过|奔跑|爬起|站起|站稳|起身|抬手|伸手|转身|回头|睁眼|张开.{0,5}(?:翅|翼)|振[翅翼]|(?:飞|掠)(?:出|过|入|越|向|离)|化(?:为|作).{0,4}(?:鸦|鸟|影)|(?:羽翼|翅膀).{0,5}(?:掠|展开)|(?:水滴|雨滴|水珠).{0,9}(?:落|悬)|悬停|悬住|振翅|振翼|恢复高度|拉高|转回|沿着[^，。]{0,15}走|顺着[^，。]{0,15}走|手掌一撑|撑上|拉上|扶上|扶起|拉出|救起|撑起|撑开|被拉|碰撞|相撞|对撞|交锋|交手|斗法|试剑|过招|格挡|招架|施法|掐诀|结印|捏诀|催动|祭出|御剑|剑气|剑光|拔剑|挥剑|劈下|劈出|斩出|刺出|气浪|符轮.{0,5}(?:展开|裂|碎)|(?:光|火|烟|粒子).{0,7}(?:涌|散|熄|闪|飞|燃|崩裂)/;

const CONTINUITY_MOTION_RE = /(?:往|向)[前后左右](?:迈|退|走)?(?:了)?[一两二三\d]+步|(?:迈|退|走)(?:了)?[一两二三\d]+步|坐下|(?:湿衣角|衣角).{0,12}(?:提起|提出来)|(?:视线|目光).{0,8}(?:移向|转向|落在)|望向|看了[^，。！？；]{1,8}一眼/;

export function requiresMotion(text: string): boolean {
  const positive = text.replace(/(?:并未|没有|不再|尚未|不要|不得|不会|不应|禁止)[^，。！？；,!?;]*[，。！？；,!?;]?/g, " ");
  return VISIBLE_MOTION_RE.test(positive) || CONTINUITY_MOTION_RE.test(positive);
}

export function inferVideoPlanMode(shot: { keyBeat?: boolean; cameraMove: string; dialogue: string; scale: string; visualPrompt?: string }): VideoPlanMode {
  if (requiresMotion(shot.visualPrompt ?? "")) return "paid_video";
  if (shot.keyBeat) return "paid_video";
  if (shot.cameraMove === "跟拍" || shot.cameraMove === "横摇" || shot.cameraMove === "微摇") return "paid_video";
  if (shot.dialogue.trim() && (shot.scale === "近景" || shot.scale === "特写")) return "paid_video";
  return "still_motion";
}

function extractSpeechCueBeforeQuote(line: string, quoteStartIdx: number): string {
  const prefix = line.slice(0, quoteStartIdx);
  // Take the last clause right before the opening quote
  const parts = prefix.split(/[。！？!?；;]/);
  return (parts.at(-1) ?? "").replace(/[：:，,\s]+$/, "").trim();
}

function extractSpeechCueAfterQuote(line: string, quoteEndIdx: number): string {
  const suffix = line.slice(quoteEndIdx, quoteEndIdx + 24);
  const firstClause = suffix.split(/[。！？!?；;，,]/)[0] ?? "";
  return firstClause.replace(/^[\s：:]+/, "").trim();
}

function matchCanonicalInCue(cue: string, canonicalNames: string[]): string | null {
  if (!cue) return null;
  const cleanedCue = stripActionSpeechSuffix(cue);
  // 1. Prefer exact or tail match against known canonical names (longest first)
  const sorted = [...canonicalNames].sort((a, b) => b.length - a.length);
  for (const name of sorted) {
    if (cleanedCue === name || cleanedCue.endsWith(name)) {
      return name;
    }
  }
  // Check substring presence near the end of cue (e.g. "一旁的陆照低声问" -> "陆照")
  let bestName: string | null = null;
  let bestPos = -1;
  for (const name of sorted) {
    const pos = cue.lastIndexOf(name);
    if (pos >= 0 && (pos > bestPos || (pos === bestPos && name.length > (bestName?.length ?? 0)))) {
      bestPos = pos;
      bestName = name;
    }
  }
  if (bestName) return bestName;
  return null;
}

export function extractCanonicalCastAndScenes(
  paragraphs: string[],
  existingAssets: Asset[] = [],
): {
  canonicalCharacterNames: string[];
  assets: ScreenwriterProposedAsset[];
} {
  const existingCharNames = new Set(
    existingAssets.filter((a) => a.kind === "character").map((a) => a.name.trim()).filter(Boolean),
  );
  const existingSceneNames = new Set(
    existingAssets.filter((a) => a.kind === "scene").map((a) => a.name.trim()).filter(Boolean),
  );

  const charCounts = new Map<string, { count: number; evidence: string }>();
  const sceneCounts = new Map<string, { count: number; evidence: string }>();

  const recordChar = (raw: string, evidence: string, weight = 1) => {
    const stripped = stripActionSpeechSuffix(raw);
    if (!isValidCanonicalCharacterName(stripped)) return;
    const prev = charCounts.get(stripped);
    charCounts.set(stripped, {
      count: (prev?.count ?? 0) + weight,
      evidence: prev?.evidence || evidence.slice(0, 48),
    });
  };

  const explicitHeadingScenes = new Set<string>();
  const recordScene = (raw: string, evidence: string, fromHeading = false) => {
    const clean = raw.replace(/^(在|来到|踏入|走进|走出|回到|站在|立于|停在)/, "").trim();
    if (!isValidCanonicalSceneName(clean)) return;
    if (fromHeading) explicitHeadingScenes.add(clean);
    const prev = sceneCounts.get(clean);
    sceneCounts.set(clean, { count: (prev?.count ?? 0) + 1, evidence: prev?.evidence || evidence.slice(0, 48) });
  };

  const verbAlternation = [...new Set([...SPEECH_ACTION_SUFFIXES, ...NARRATIVE_ACTION_VERBS])].join("|");
  const actionSubjectRe = new RegExp(`(?:^|[，。！？!?；;\\s])([\\u4e00-\\u9fa5]{2,3})(?:[（(][^）)]{0,16}[）)])?(?:${verbAlternation})`, "g");
  const coSubjectDuelRe = /(?:^|[，。！？!?；;\s])([\u4e00-\u9fa5]{2,3})[与和跟同]([\u4e00-\u9fa5]{2,3})(?:在[\u4e00-\u9fa5]{1,8})?(?:对峙|交锋|交手|斗法|试剑|过招|相视|并肩)/g;

  for (const line of paragraphs) {
    // 1. Scene heading location extraction (e.g. "第一场 · 天渊崖边 · 夜")
    const sceneHeadMatch = /^第[零一二三四五六七八九十百千万0-9]+[场幕][\s\u3000·:：-]+(.+)$/.exec(line);
    if (sceneHeadMatch) {
      const segs = sceneHeadMatch[1]!.split(/[·\s\u3000—-]+/).map((s) => s.trim()).filter(Boolean);
      const locCandidate = segs[0]?.replace(/[外内前后旁中]$/, "") ?? "";
      if (locCandidate && locCandidate.length >= 2) recordScene(locCandidate, line, true);
      continue;
    }

    // 1b. Screenplay character bio bullet ("- 顾玄（青衫剑修）：沉稳内敛")
    const bioBullet = /^[-•*·]\s*([\u4e00-\u9fa5]{2,4})(?:[（(][^）)]{0,40}[）)])?[：:]/.exec(line);
    if (bioBullet) {
      recordChar(bioBullet[1]!, line, 3);
      continue;
    }

    // 2. Strict screenplay speaker or character roster colon format ("林晚：..." or "人物：顾玄（...）、沈清（...）")
    const spColon = /^([^：:（(\s]{2,10})(?:[（(][^）)]{0,24}[）)])?[：:]\s*(.+)$/.exec(line);
    if (spColon && !/^第\s*[零一二三四五六七八九十百千万0-9]+\s*[章回卷节篇场幕集]/.test(line)) {
      const rawHead = spColon[1]!.trim();
      if (CHARACTER_ROSTER_HEADER_RE.test(rawHead)) {
        const cleanedRoster = spColon[2]!.replace(/[（(][^）)]{0,48}[）)]/g, "");
        for (const seg of cleanedRoster.split(/[、，,；;／/|\s]+/)) {
          const roleName = seg.split(/[—\-:：]/)[0]?.trim() ?? "";
          if (isValidCanonicalCharacterName(roleName)) recordChar(roleName, line, 3);
        }
        continue;
      }
      if (!NON_CHARACTER_META_HEADER_RE.test(rawHead)) {
        const candidate = stripActionSpeechSuffix(rawHead);
        if (candidate !== "旁白" && isValidCanonicalCharacterName(candidate)) recordChar(candidate, line, 2);
      }
    }

    // 3. Narrative speech/action cues before & after ACTUAL dialogue quotes (require verb/colon cue!)
    const quoteRe = /[“「]([^”」]{1,200})[”」]/g;
    let qm: RegExpExecArray | null;
    while ((qm = quoteRe.exec(line)) !== null) {
      if (isLikelyNonDialogueQuote(qm[1]!, line, qm.index)) continue;
      const beforeCue = extractSpeechCueBeforeQuote(line, qm.index);
      const afterCue = extractSpeechCueAfterQuote(line, qm.index + qm[0].length);
      const hasColonBefore = /[：:]\s*$/.test(line.slice(Math.max(0, qm.index - 4), qm.index));
      if (beforeCue && (cueHasSpeechActionVerb(beforeCue) || hasColonBefore)) {
        const tailMatch = /([\u4e00-\u9fa5]{2,8})$/.exec(beforeCue);
        if (tailMatch && isValidCanonicalCharacterName(stripActionSpeechSuffix(tailMatch[1]!))) recordChar(tailMatch[1]!, line, 2);
        else {
          const headSubj = /(?:^|[，,])([\u4e00-\u9fa5]{2,3}?)(?:压低|翻开|推开|推门|指向|放下|拿起|端起|合上|握住|攥紧|走近|走进|站起|坐下|转身|回头|抬头|低头|抬眼|微微|缓缓|轻轻|慢慢|冷冷|淡淡|笑着|沉声|低声|轻声)/.exec(beforeCue);
          if (headSubj) recordChar(headSubj[1]!, line, 2);
        }
      }
      if (afterCue && cueHasSpeechActionVerb(afterCue)) {
        const headMatch = /^([\u4e00-\u9fa5]{2,8})/.exec(afterCue);
        if (headMatch) recordChar(headMatch[1]!, line, 2);
      }
    }

    // 3b. Unquoted comma-speech ("陆照问，那一声，是麒麟？" / "沈砚轻声道，小心脚下。")
    const unquotedSpeech = parseUnquotedSpeech(line);
    if (unquotedSpeech && !/^第\s*[零一二三四五六七八九十百千万0-9]+\s*[章回卷节篇场幕集]/.test(line)) {
      const candidate = stripActionSpeechSuffix(unquotedSpeech.cue);
      if (candidate && candidate !== "旁白") recordChar(candidate, line, 2);
    }

    // 4. General narrative subject + speech/action verb mentions, co-subject duels, and off-screen voice attribution
    actionSubjectRe.lastIndex = 0;
    let am: RegExpExecArray | null;
    while ((am = actionSubjectRe.exec(line)) !== null) recordChar(am[1]!, line, 1);
    coSubjectDuelRe.lastIndex = 0;
    let dm: RegExpExecArray | null;
    while ((dm = coSubjectDuelRe.exec(line)) !== null) {
      recordChar(dm[1]!, line, 2);
      recordChar(dm[2]!, line, 2);
    }
    const offVoiceM = /(?:院外|门外|屋外|窗外|电话那头|听筒里)传来([\u4e00-\u9fa5]{2,4}?)(?:低沉|沉稳|清冷|熟悉|沙哑|焦急)?的?(?:声音|嗓音|呼喊)/.exec(line);
    if (offVoiceM) recordChar(offVoiceM[1]!, line, 2);

    // 5. Concrete scene/location mentions with explicit suffix
    LOCATION_SUFFIX_RE.lastIndex = 0;
    let lm: RegExpExecArray | null;
    while ((lm = LOCATION_SUFFIX_RE.exec(line)) !== null) {
      const cleanedLoc = cleanExtractedLocationName(lm[1]!);
      if (cleanedLoc.length >= 2) recordScene(cleanedLoc, line);
    }
  }

  const canonicalCharacterNames = [
    ...existingCharNames,
    ...[...charCounts.entries()]
      .filter(([name, info]) => !existingCharNames.has(name) && info.count >= 2)
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 24)
      .map(([name]) => name),
  ];

  const assets: ScreenwriterProposedAsset[] = [];
  for (const [name, info] of [...charCounts.entries()].sort((a, b) => b[1].count - a[1].count)) {
    if (info.count < 2 && !existingCharNames.has(name)) continue;
    assets.push({ kind: "character", name, description: `原文出现 ${info.count} 次 · 出处：「${info.evidence}」`, evidenceExcerpt: info.evidence, mentionCount: info.count });
    if (assets.length >= 20) break;
  }

  const allKnownScenes = [...new Set([...sceneCounts.keys(), ...existingSceneNames])];
  let addedScenes = 0;
  for (const [name, info] of [...sceneCounts.entries()].sort((a, b) => b[1].count - a[1].count || b[0].length - a[0].length)) {
    if (info.count < 1 && !existingSceneNames.has(name)) continue;
    if (
      !explicitHeadingScenes.has(name) &&
      !existingSceneNames.has(name) &&
      name.length <= 3 &&
      allKnownScenes.some((longer) => longer.length > name.length && longer.endsWith(name))
    ) {
      continue;
    }
    assets.push({ kind: "scene", name, description: `原文场景出处：「${info.evidence}」`, evidenceExcerpt: info.evidence, mentionCount: info.count });
    addedScenes += 1;
    if (addedScenes >= 12) break;
  }

  return { canonicalCharacterNames, assets };
}

export type ResolvedParagraphSpeech = {
  dialogue: string;
  speaker: string;
  speakerAssetId: string | null;
  speakerStatus: SpeakerStatus;
  rawSpeakerHint: string;
};

/**
 * Decouples spoken dialogue from speaker resolution:
 * - Never binds narrative phrases like "陆照问" or "沈砚抬眼" as character names.
 * - Matches canonical characters first; if a line has spoken dialogue with no reliable
 *   canonical speaker, marks `speakerStatus: "unconfirmed"` so TTS will safely block it.
 */
export function resolveParagraphSpeaker(
  paragraph: string,
  canonicalNames: string[],
  assetIdByName?: Map<string, string>,
): ResolvedParagraphSpeech {
  const line = paragraph.trim();
  if (isCreativeBriefOnly(line) || isScriptMetadataLine(line)) {
    return { dialogue: "", speaker: "", speakerAssetId: null, speakerStatus: "none", rawSpeakerHint: "" };
  }
  const quoted = extractScriptDialogueLines(line);
  // Find the quote position of the actual first spoken dialogue (skipping quoted shop/book names!)
  let dialogueQuoteIdx = -1;
  if (quoted.length > 0) {
    const qRe = /[“「]([^”」]{1,200})[”」]/g;
    let qm: RegExpExecArray | null;
    while ((qm = qRe.exec(line)) !== null) {
      if (!isLikelyNonDialogueQuote(qm[1]!, line, qm.index)) {
        dialogueQuoteIdx = qm.index;
        break;
      }
    }
  }

  // Case 1: Quoted Chinese novel dialogue (“...” / 「...」)
  if (quoted.length > 0 && dialogueQuoteIdx >= 0) {
    const dialogue = quoted.join(" ");
    const beforeCue = extractSpeechCueBeforeQuote(line, dialogueQuoteIdx);
    const closeIdx = line.indexOf(
      line[dialogueQuoteIdx] === "“" ? "”" : "」",
      dialogueQuoteIdx + 1,
    );
    const afterCue =
      closeIdx > dialogueQuoteIdx ? extractSpeechCueAfterQuote(line, closeIdx + 1) : "";

    const matched =
      matchCanonicalInCue(beforeCue, canonicalNames) ??
      matchCanonicalInCue(afterCue, canonicalNames);
    if (matched) {
      return {
        dialogue,
        speaker: matched,
        speakerAssetId: assetIdByName?.get(matched) ?? null,
        speakerStatus: "confirmed",
        rawSpeakerHint: beforeCue || afterCue,
      };
    }

    for (const cue of [beforeCue, afterCue]) {
      const stripped = stripActionSpeechSuffix(cue);
      if (isValidCanonicalCharacterName(stripped) && canonicalNames.includes(stripped)) {
        return {
          dialogue,
          speaker: stripped,
          speakerAssetId: assetIdByName?.get(stripped) ?? null,
          speakerStatus: "confirmed",
          rawSpeakerHint: cue,
        };
      }
    }

    return {
      dialogue,
      speaker: "",
      speakerAssetId: null,
      speakerStatus: "unconfirmed",
      rawSpeakerHint: beforeCue || afterCue,
    };
  }

  // Case 2: Unquoted narrative speech with comma ("陆照问，那一声，是麒麟？")
  const commaSpeechMatch = parseUnquotedSpeech(line);
  if (commaSpeechMatch && !/^第\s*[零一二三四五六七八九十百千万0-9]+\s*[章回卷节篇场幕集]/.test(line)) {
    const { cue, speech } = commaSpeechMatch;
    const stripped = stripActionSpeechSuffix(cue);
    const matched =
      matchCanonicalInCue(cue, canonicalNames) ??
      (isValidCanonicalCharacterName(stripped) &&
      (canonicalNames.length === 0 || canonicalNames.includes(stripped))
        ? stripped
        : null);
    if (speech.length >= 2) {
      if (matched) {
        return {
          dialogue: speech,
          speaker: matched,
          speakerAssetId: assetIdByName?.get(matched) ?? null,
          speakerStatus: "confirmed",
          rawSpeakerHint: cue,
        };
      }
      return {
        dialogue: speech,
        speaker: "",
        speakerAssetId: null,
        speakerStatus: "unconfirmed",
        rawSpeakerHint: cue,
      };
    }
  }

  // Case 3: Screenplay colon format ("林晚（轻声）：这家店居然还开着。")
  const spColon = /^([^：:（(\s]{1,10})(?:[（(][^）)]{0,24}[）)])?[：:]\s*(.+)$/.exec(line);
  if (spColon && !/^第\s*[零一二三四五六七八九十百千万0-9]+\s*[章回卷节篇场幕集]/.test(line)) {
    const rawSpeaker = spColon[1]!.trim();
    const speech = spColon[2]!.trim();
    if (NON_CHARACTER_META_HEADER_RE.test(rawSpeaker)) {
      return { dialogue: "", speaker: "", speakerAssetId: null, speakerStatus: "none", rawSpeakerHint: "" };
    }
    if (rawSpeaker === "旁白") {
      return { dialogue: speech, speaker: "旁白", speakerAssetId: null, speakerStatus: "confirmed", rawSpeakerHint: "旁白" };
    }
    const stripped = stripActionSpeechSuffix(rawSpeaker);
    const matched =
      matchCanonicalInCue(rawSpeaker, canonicalNames) ??
      (isValidCanonicalCharacterName(stripped) && (canonicalNames.length === 0 || canonicalNames.includes(stripped)) ? stripped : null);
    if (matched) {
      return { dialogue: speech, speaker: matched, speakerAssetId: assetIdByName?.get(matched) ?? null, speakerStatus: "confirmed", rawSpeakerHint: rawSpeaker };
    }
    return { dialogue: speech, speaker: "", speakerAssetId: null, speakerStatus: "unconfirmed", rawSpeakerHint: rawSpeaker };
  }
  return { dialogue: "", speaker: "", speakerAssetId: null, speakerStatus: "none", rawSpeakerHint: "" };
}

export function extractDialogueTurnsFromParagraph(
  paragraph: string, canonicalNames: string[], assetIdByName?: Map<string, string>,
): Array<{ speaker: string; speakerAssetId: string | null; text: string }> {
  const line = paragraph.trim();
  const turns: Array<{ speaker: string; speakerAssetId: string | null; text: string }> = [];
  const qRe = /[“「]([^”」]{1,200})[”」]/g;
  let qm: RegExpExecArray | null;
  let lastSpeaker = "";
  while ((qm = qRe.exec(line)) !== null) {
    const text = qm[1]!.trim();
    if (!text || isLikelyNonDialogueQuote(text, line, qm.index)) continue;
    const before = extractSpeechCueBeforeQuote(line, qm.index);
    const after = extractSpeechCueAfterQuote(line, qm.index + qm[0].length);
    const matched = matchCanonicalInCue(before, canonicalNames) ?? matchCanonicalInCue(after, canonicalNames) ?? lastSpeaker;
    if (matched) lastSpeaker = matched;
    turns.push({ speaker: matched || "", speakerAssetId: matched ? (assetIdByName?.get(matched) ?? null) : null, text });
  }
  return turns;
}
