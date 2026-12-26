import { techniqueConflict } from "./technique-conflict";
import {
  hasNoVisiblePeople,
  resolveVisualFocus,
  splitCurrentShotClauses,
  stripNegatedFocusDirectives,
  visualFocusConflict,
} from "./prompt-compiler-focus";
import type { ShotPerformanceSheet } from "./types/performance-sheet";

type Sheet = Pick<
  ShotPerformanceSheet,
  "intent" | "openingState" | "beats" | "keepConstraints" | "endingState" | "technique"
>;

interface ActionFamily {
  label: string;
  pattern: RegExp;
}

const ACTION_FAMILIES: ReadonlyArray<ActionFamily> = [
  { label: "抽取", pattern: /抽出|抽走|抽离|抽取|抽(?=信|纸|卡)|取出来|取出|拿出来|抽出来/g },
  { label: "打开", pattern: /打开|推开|开启|开(?=门|窗|盒)|推门/g },
  { label: "关闭", pattern: /关上|关闭|合上|关(?=门|窗|盒)/g },
  { label: "放下", pattern: /放下|搁下|放置/g },
  { label: "拿起", pattern: /拿起|拾起|捡起/g },
];

const WHOLE_SHOT_SCOPE_RE = /全程|整镜|从头到尾|始终|一直|绝不|完全不/;
const REVISION_MARKER_RE = /(?:改成|改为|改为只|改为不)/;
const TEMPORAL_BEFORE_RE = /(?:先(?:别|不|未|勿|没有)|前[一二两三四五六七八九十\d]+秒|起初|一开始|最初)/;
const TEMPORAL_AFTER_RE = /(?:随后|然后|之后再|后再|再|后[一二两三四五六七八九十\d]+秒)/;
const CANCEL_CLAUSE_RE = /(?:取消|撤销|放弃|删除|作废)(?:之前|刚才|原本|先前)?(?:的)?/;

const EXCLUDED_SUBJECT_RE =
  /(手指|指尖|手部|手掌|手|手臂)(?:.{0,4})(?:不能|不可|不要|禁止|严禁|勿|别|不得|不许)(?:入画|出现|露出|出镜|拍到|入镜)|(?:不出现|不拍|别拍|禁止出现|不能入画)(?:任何)?(?:的)?(手指|指尖|手部|手掌|手)/g;

const CAMERA_STATIC_RE =
  /(?:镜头|机位|画面)(?:从头到尾|全程|始终|一直)?(?:都)?(?:不能|不可|不要|禁止|严禁|勿|别|不得|不许)(?:移动|运动|推拉|摇移|横移|跟拍|晃动|推近|拉远)|(?:严格)?固定机位(?:不动|不移动)?/;

const CAMERA_MOVE_RE =
  /(?:(?:横移|纵移|推镜|拉镜|缓推|缓拉|横摇|跟拍|环绕|升降|爬升|俯冲|摇镜|推近|拉远)|(?:镜头|机位)(?:全程|一直|缓慢|快速|向右|向左|向前|向后)?(?:移动|推进|拉出|摇动))/;

const CONTACT_CONFLICT_RE =
  /(?:没有|未|还没|还没有|不曾|尚未)(?:碰到|接触|触碰|碰触|触及|捏住|夹住).{0,25}(?:已经|已被|便已|早已).{0,15}(?:夹起|夹住|握住|抓住|拿起|提起|抽起|抽出)/;

interface ActionEvent {
  source: "visual" | "sheet" | "negative" | "compiled";
  sentenceIndex: number;
  charIndex: number;
  negative: boolean;
  object: string;
  all: boolean;
  wholeShot: boolean;
  hasTemporalBefore: boolean;
  hasTemporalAfter: boolean;
  hasRevision: boolean;
}

function normalizeObjectToken(raw: string): string {
  if (/^(信纸|信角|夹页信|信|纸)$/.test(raw)) return "信纸";
  return raw;
}

function splitSentencesWithOffsets(text: string): Array<{ text: string; start: number; index: number }> {
  const result: Array<{ text: string; start: number; index: number }> = [];
  const re = /[^。！？；;\n.!?;]+/g;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = re.exec(text)) !== null) {
    const trimmed = m[0].trim();
    if (!trimmed) continue;
    result.push({ text: trimmed, start: m.index, index: idx++ });
  }
  return result;
}

function detectCameraMotionConflict(currentText: string): string | null {
  if (!CAMERA_STATIC_RE.test(currentText)) return null;
  const positiveClauses = currentText
    .split(/[，,。！？；;\n.!?;]+/)
    .map((c) => c.trim())
    .filter(
      (c) =>
        c.length > 0 &&
        !/(?:不能|不可|不要|禁止|严禁|勿|别|不得|不许|无需|不必)(?:移动|运动|推拉|摇移|横移|跟拍|晃动|推近|拉远|推进)/.test(
          c,
        ),
    );
  if (positiveClauses.some((c) => CAMERA_MOVE_RE.test(c))) {
    return "镜头同时要求禁止移动和执行运镜动作；请统一运镜指令。";
  }
  return null;
}

function detectExcludedPartActionConflict(currentText: string): string | null {
  const excluded = new Set<string>();
  for (const m of currentText.matchAll(EXCLUDED_SUBJECT_RE)) {
    const part = m[1] || m[2];
    if (part) excluded.add(part);
  }
  if (excluded.size === 0) return null;

  const clauses = currentText
    .split(/[，,。！？；;\n.!?;]+/)
    .map((c) => c.trim())
    .filter(Boolean);

  for (const part of excluded) {
    const partGroup = part.startsWith("手") ? /(?:手指|指尖|手部|手掌|手)/ : new RegExp(part);
    const hasPositiveInFrameAction = clauses.some((clause) => {
      if (!partGroup.test(clause)) return false;
      if (/(?:不能|不可|不要|禁止|严禁|勿|别|不得|不许|不出现|不拍|不露)/.test(clause)) {
        return false;
      }
      if (CANCEL_CLAUSE_RE.test(clause)) return false;
      return /(?:画面|镜头|按住|按着|压住|夹起|夹住|拿起|推开|触碰|轻触|碰|伸入|放在|停留|位于)/.test(
        clause,
      );
    });
    if (hasPositiveInFrameAction) {
      return `画面禁止「${part}」入画，却要求「${part}」在画面中执行动作；请明确可见主体。`;
    }
  }
  return null;
}

function collectActionEvents(
  source: ActionEvent["source"],
  text: string,
  pattern: RegExp,
): ActionEvent[] {
  const events: ActionEvent[] = [];
  const sentences = splitSentencesWithOffsets(text);
  for (const sent of sentences) {
    const s = sent.text;
    const subClauses = s.split(/[，,、]+/);
    let offset = 0;
    for (const clause of subClauses) {
      const clauseStart = s.indexOf(clause, offset);
      offset = clauseStart + clause.length;
      const re = new RegExp(pattern.source, "g");
      for (const m of clause.matchAll(re)) {
        const idx = m.index ?? 0;
        const before = clause.slice(0, idx);
        const after = clause.slice(idx + m[0].length);
        // “尚未抽出的部分” names the remaining portion, not a second action.
        // Skip only that relative clause. A verb governing it still counts.
        if (m[0] === "抽出" && /(?:尚未|未)$/.test(before) &&
            /^的(?:部分|那部分|另一半|一半)/.test(after)) continue;
        const isCancelled = CANCEL_CLAUSE_RE.test(before);
        const isNegatedBefore =
          /(?:不|不能|不可|不要|禁止|严禁|勿|别|未|没有|不得|尚未|绝不)(?:再|要|去|将|把|让|使|能|可)?$/.test(
            before.trim(),
          ) || /(?:不|不能|不可|不要|禁止|严禁|勿|别|不得|未|没有|绝不).{0,10}$/.test(before);
        const isNegatedAfter = /^(?:不了|不得|失败)/.test(after.trim());
        const negative = isCancelled || isNegatedBefore || isNegatedAfter;
        const nearby = `${before.slice(-10)}${m[0]}${after.slice(0, 12)}`;
        const rawObj = nearby.match(/书签|夹页信|信纸|信角|信|纸|门|窗|盒/)?.[0] ?? "";
        events.push({
          source,
          sentenceIndex: sent.index,
          charIndex: sent.start + clauseStart + idx,
          negative,
          object: normalizeObjectToken(rawObj),
          all: /全部|完全|整张|整个/.test(nearby),
          wholeShot: WHOLE_SHOT_SCOPE_RE.test(s),
          hasTemporalBefore: TEMPORAL_BEFORE_RE.test(clause) || TEMPORAL_BEFORE_RE.test(s.slice(0, clauseStart + idx)),
          hasTemporalAfter: TEMPORAL_AFTER_RE.test(before) || TEMPORAL_AFTER_RE.test(s.slice(0, clauseStart + idx)),
          hasRevision: REVISION_MARKER_RE.test(s),
        });
      }
    }
  }
  return events;
}

function eventsConflict(neg: ActionEvent, pos: ActionEvent): boolean {
  if (neg.object && pos.object && neg.object !== pos.object) return false;
  if (neg.all && !pos.all) return false;

  // Same-source temporal reconciliation only applies when visualPrompt states:
  // "before/earlier NOT X, later/then X" without whole-shot locks or revision markers.
  if (neg.source === pos.source && neg.source === "visual") {
    const negBeforePos = neg.charIndex < pos.charIndex;
    if (
      negBeforePos &&
      !neg.wholeShot &&
      !pos.wholeShot &&
      !neg.hasRevision &&
      !pos.hasRevision &&
      neg.hasTemporalBefore &&
      pos.hasTemporalAfter
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Conservative, explainable semantic contract validator for shot visualPrompt,
 * performance sheet, negativePrompt, and compiled prompt.
 * Absence of a detected conflict is not semantic verification.
 */
export function performanceContractConflict(
  visualPrompt: string,
  sheet: Sheet | null,
  negativePrompt = "",
  compiledPrompt = "",
): string | null {
  const currentVisual = splitCurrentShotClauses(visualPrompt).join("。");
  // A timed stop ends an earlier action. Never discard a global prohibition,
  // an unordered beat, or a prohibition concerning a different prop.
  const completedStops = new Set<string>();
  let lastExtractionEnd = -1;
  for (const beat of sheet?.beats ?? []) {
    const range = /^(\d+(?:\.\d+)?)\s*[-–~]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)?$/.exec(beat.timeRange.trim());
    if (!range || Number(range[2]) <= Number(range[1])) continue;
    if (lastExtractionEnd >= 0 && Number(range[1]) >= lastExtractionEnd &&
        !WHOLE_SHOT_SCOPE_RE.test(beat.action) && !/书签|卡片/.test(beat.action) &&
        /不再继续抽(?:纸|信|出)/.test(beat.action)) {
      completedStops.add(beat.action);
    }
    if (!/书签|卡片/.test(beat.action) &&
        collectActionEvents("sheet", beat.action, /抽出|抽走|抽取|抽(?=纸|信)/g).some(e => !e.negative)) {
      lastExtractionEnd = Number(range[2]);
    }
  }
  const authored = sheet
    ? [
        sheet.intent,
        sheet.openingState,
        ...sheet.beats.map((b) => b.action),
        ...sheet.keepConstraints,
        sheet.endingState,
      ]
        .filter(Boolean)
        .join("。")
    : "";

  // Recheck the actual compiled performance block, excluding neighbouring shots.
  const rendered = compiledPrompt.split(/\[单镜表演单[^\]]*\]/).slice(1)
    .map((block) => block.split(/\n\s*\[/)[0] ?? "")
    .map((block) => splitCurrentShotClauses(block).join("。")).join("。");
  const sheetText = [splitCurrentShotClauses(authored).join("。"), rendered].filter(Boolean).join("。");
  const instruction = sheet?.technique?.instruction.trim() ||
    compiledPrompt.match(/^本镜技法：([^\r\n]+)$/mu)?.[1]?.trim();
  if (instruction) {
    const issue = techniqueConflict(instruction, [currentVisual, authored, rendered || compiledPrompt], negativePrompt);
    if (issue) return issue;
  }
  let actionText = sheetText;
  for (const stop of completedStops) {
    actionText = actionText.replaceAll(stop, stop.replace(/不再继续抽(?:纸|信|出)/g, "停住"));
  }
  const noFaceVisual =
    resolveVisualFocus(currentVisual) === "hand" ||
    hasNoVisiblePeople(currentVisual) ||
    /不露脸|不露面部|不出现脸/.test(currentVisual);

  const airborneBeforeTouch = /(?:还未|尚未|没有|未曾|还没)(?:接触|碰到|触碰|触到)[^。；]{0,12}(?:信纸?|纸张?|信笺|信封|书页)(?:却|就|便|已经|已){0,3}(?:飘到|飘起|浮起|升起|悬起|飞起|被抽出)/;
  const reversedContact = /(?:纸张|信纸|纸角|信角|信笺)(?:先|首先)(?:自行|自己)?(?:升起|悬起|浮起|飘起).{0,18}(?:随后|然后|之后|才).{0,8}(?:触到|碰到|接触|触碰)/;
  if (/(?:先|首先)(?:触碰|碰|接触|触到)/.test(currentVisual) &&
      sheetText.split(/[。；\n]/).some((line) => !/(?:禁止|不要|不可|避免|不得|不能)/.test(line) && (reversedContact.test(line) || airborneBeforeTouch.test(line)))) {
    return "要求先接触纸张，但表演指令让纸张先升起，请明确动作次序。";
  }

  if (noFaceVisual && sheetText) {
    const positiveSheet = stripNegatedFocusDirectives(
      sheetText.replace(
        /(?:不|不要|禁止|勿|严禁|别|不可|不能)(?:出现|露出|显示|拍摄|动|转|移动)?(?:眼神|眼睛|双眼|双眸|脸庞|抬眼|面部|五官|肩颈|额发|双唇|脸|抬头)/g,
        "",
      ),
    );
    if (/眼神|眼睛|双眼|双眸|脸庞|抬眼|面部|五官|肩颈|额发|双唇|视线|抬头/.test(positiveSheet)) {
      return "画面限定手部或无人，但表演单要求眼神、面部或身体表演；请修改后重试。";
    }
  }

  const focusError = visualFocusConflict(visualPrompt);
  if (focusError) return focusError;

  const excludedPartError = detectExcludedPartActionConflict(currentVisual);
  if (excludedPartError) return excludedPartError;

  const cameraError = detectCameraMotionConflict(currentVisual);
  if (cameraError) return cameraError;

  const combined = [currentVisual, sheetText, compiledPrompt].filter(Boolean).join("。");
  if (CONTACT_CONFLICT_RE.test(combined)) {
    return "接触状态同时为未接触和已经夹住，请明确动作时序。";
  }

  for (const { label, pattern } of ACTION_FAMILIES) {
    const events: ActionEvent[] = [
      ...collectActionEvents("visual", currentVisual, pattern),
      ...(sheetText ? collectActionEvents("sheet", actionText, pattern) : []),
    ];
    if (negativePrompt && new RegExp(pattern.source).test(negativePrompt)) {
      events.push({
        source: "negative",
        sentenceIndex: 0,
        charIndex: 0,
        negative: true,
        object: "",
        all: false,
        wholeShot: true,
        hasTemporalBefore: false,
        hasTemporalAfter: false,
        hasRevision: false,
      });
    }
    const negatives = events.filter((e) => e.negative);
    const positives = events.filter((e) => !e.negative);
    for (const neg of negatives) {
      for (const pos of positives) {
        if (eventsConflict(neg, pos)) {
          return `「${label}」同时被要求和禁止；请核对对象与时间顺序后修改。`;
        }
      }
    }
  }

  return null;
}
