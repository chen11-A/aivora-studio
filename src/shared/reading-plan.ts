import type { Shot } from "./types/domain";
import { resolveShotTrimWindow } from "./media-selection";

export function readingTarget(text: string) {
  const count = Array.from(text.replace(/[\s\p{P}]/gu, "")).length;
  return Math.max(2, Math.ceil(count * 2.5) / 10);
}

const readability = /可读|读清|读出|辨认|认清|看清文字|清晰可见|原文|正文|署名|落款|写着|显字|文字内容|字样/u;
const optional = /(?:无需|不必|不用|禁止|不可|暂不|不能|不让).{0,8}(?:读|看清|辨认|显|露出)/u;

function mustRead(shot: Shot) {
  return (shot.performanceSheet?.keepConstraints ?? []).filter(line =>
    line.trim().startsWith("本镜必须交代：") && readability.test(line) && !optional.test(line));
}

function literalReading(raw: string) {
  const parts: string[] = [];
  // Quoted text may include line breaks or semicolons. Keep those inside the literal.
  for (const part of raw.matchAll(/[「“『"]([^」”』"]+)[」”』"]|([^；;\n「“『"]+)/gu)) {
    if (part[1]) parts.push(part[1]);
    else {
      const literal = part[2]?.match(/(?:原文|正文|文字|内容|落款|署名|信纸|纸面|字样|写着|读清|读出|显示)\s*[：:]\s*(.+)$/u);
      if (literal?.[1]?.trim()) parts.push(literal[1]);
    }
  }
  const text = parts.join("").trim();
  if (text) return text;
  // A single plain literal may also be entered without a label. Never time surrounding directions.
  return raw && !/[；;\n「」“”"：:]/u.test(raw) &&
    !/禁止|只露|仅露|不许|不要|不得|避免|只能|只可|字形|乱码|布局|正楷|变形|字幕|招牌|片名|必须|文字|信纸|画面|纸面|清晰|可见/u.test(raw) &&
    !readability.test(raw) && !optional.test(raw) ? raw : "";
}

export function quotedReading(shot: Shot) {
  const explicit = literalReading(shot.visibleTextConstraint?.trim() ?? "");
  return explicit || mustRead(shot).map(literalReading).join("");
}

export function missingReading(shot: Shot) {
  const raw = shot.visibleTextConstraint ?? "";
  const required = mustRead(shot);
  const visible = literalReading(raw.trim());
  const audience = required.map(literalReading).join("");
  if (visible && audience && !visible.replace(/\s/gu, "").includes(audience.replace(/\s/gu, "")))
    return "表演单必读原文与画面文字要求不一致，请先统一。";
  return !visible && !audience && (required.length || (readability.test(raw) && !optional.test(raw)))
    ? "请在可见文字要求中用「」或“原文：”写出完整文字，再核对阅读时间。" : null;
}

export function inkTextIssue(shot: Shot, actual: unknown) {
  const compact = (v: string) => v.normalize("NFC").replace(/\s+/gu, "");
  const expected = quotedReading(shot);
  if (expected && (typeof actual !== "string" || compact(expected) !== compact(actual)))
    return "纸面叠字与当前要求的原文不一致，请核对文字及标点后重新合成。";
  return missingReading(shot);
}

export const frameAtOrAfter = (seconds: number) => Math.ceil(seconds * 24 - 1e-8);
export const framesToRead = (seconds: number, rate = 1) => frameAtOrAfter(seconds * rate);

export function readingInterval(shot: Shot, availableFrames: number, targetSec: number, ticks?: string) {
  const win = resolveShotTrimWindow(shot);
  const start = Math.max(0, frameAtOrAfter(win.trimInSec));
  const end = Math.min(availableFrames, Math.floor(win.trimOutSec * 24 + 1e-8));
  const clear = ticks === undefined ? Math.max(0, end - start) :
    ticks.slice(start, end).split("0").reduce((longest, run) => Math.max(longest, run.length), 0);
  const required = framesToRead(targetSec, win.playbackRate);
  return { clear, required, seconds: clear / 24 / win.playbackRate, missing: Math.max(0, required - clear) };
}

// A quoted requirement is a planning constraint. Neither a full-width slip nor a
// changed playback rate proves that any glyph was present or legible.
export function tailWindow(shot: Shot) {
  const beats = shot.performanceSheet?.beats;
  const start = (i: number) => Number(beats?.at(i)?.timeRange.match(/^\s*(\d+(?:\.\d+)?)/)?.[1]);
  const locked = frameAtOrAfter(start(-2));
  const holdAt = frameAtOrAfter(start(-1));
  const total = Math.round(shot.durationSec * 24);
  if (!beats || beats.length < 3 || !(locked > 0 && holdAt > locked && holdAt < total)) return null;
  const text = quotedReading(shot);
  const target = text ? readingTarget(text) : 0;
  const needed = framesToRead(target);
  const available = total - locked;
  return { locked, total, available, lockUntilSec:start(-2), hold: total - holdAt, text, target, needed, missing: Math.max(0, needed - available) };
}

export function readingHint(shot: Shot, flowSec?: number) {
  const t = tailWindow(shot);
  const missing = missingReading(shot);
  if (missing) return missing;
  if (flowSec && !t) return "请核对保留区间，无法估计末段。";
  const text = quotedReading(shot);
  const info = text ? readingInterval(shot, Math.round(shot.durationSec * 24), readingTarget(text)) : null;
  const report = info ? "原文「" + text + "」预计需 " + readingTarget(text) + " 秒。当前裁窗按播放速度需 " +
    info.required + " 帧，最多 " + info.clear + " 帧。定格不计入可读证据。" :
    shot.visibleTextConstraint?.trim() ? "请用「」标出完整可读原文以估计阅读时间。" : "";
  if (!t || (!text && !flowSec)) return report;
  return report + " 若只改末两拍，按原速保留 " + t.locked + " 帧，可改 " + t.available + " 帧（" +
    (t.available / 24).toFixed(3) + " 秒），其中停留 " + t.hold + " 帧。" +
    (t.missing ? "原速至少需 " + t.needed + " 帧，即使全程显字仍差 " + t.missing +
      " 帧。请先调整并复核保护范围、节拍或文字要求。不会自动延时、换声或改字幕。" :
      text ? "遮挡和逐步显字会缩短窗口，请原速连看。" : "");
}
