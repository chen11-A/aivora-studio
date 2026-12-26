import { resolveVisualFocus } from "../../shared/prompt-compiler-focus";
import type { Shot } from "../../shared/types/domain";
import type { ShotPerformanceSheet } from "../../shared/types/performance-sheet";

const editor = /^(?:后期|剪辑时|用|以|通过|使用)[^，。；\n]{0,32}字幕(?:过渡|衔接|接入|接上|转入|引出)[^，。；\n]*$/u;
const quote = /[“”‘’「」『』"'《》]/u;
const visible = /翻|拿|抽|握|夹|滑|移|伸|捏|松手|松开|递给|递出|停一下|停顿|打开|合上|触碰|捡|压住/u;

function sameLength(clause: string, duration: number) {
  const value = /^(?:保持|持续|总长|共计|时长)\s*([一二三四五六七八九十]|\d+(?:\.\d+)?)\s*秒$/.exec(clause)?.[1];
  return value !== undefined && (Number(value) || "零一二三四五六七八九十".indexOf(value)) === duration;
}

// Only specialize the lossless local draft. A rewritten beat, a quotation or a
// missing direction must retain the ordinary complete prompt for author review.
export function scopeHandActions(shot: Shot, source: ShotPerformanceSheet) {
  const raw = shot.visualPrompt.trim();
  if (source.sourceMode !== "offline_draft" || resolveVisualFocus(raw) !== "hand" ||
      !raw || quote.test(raw) || !source.beats.every(b => b.timeRange.trim()) ||
      source.beats.map(b => b.action).join("").trim() !== raw) return null;
  const notes = new Set<string>();
  const staged = new Set<string>();
  const constraints = new Set(source.keepConstraints.map(c => c.trim()));
  const noText = /(?:不要|禁止|不得|不允许|不)[^，。；\n]{0,10}(?:生成文字|叠加字幕|出现字幕|加字幕|出字)/.test(raw);
  const beats = source.beats.map(beat => {
    const clauses = beat.action.split(/(?<=[，。；\n])/u).filter(part => {
      const key = part.trim().replace(/[，。；]$/u, "");
      if (!key || !constraints.has(key)) return true;
      if (noText && editor.test(key)) { notes.add(key); return false; }
      if (key === source.endingState) return false;
      if (sameLength(key, shot.durationSec)) { staged.add(key); return false; }
      if (visible.test(key) && !/^(?:原始|保留|维持|禁止|不|避免)/u.test(key)) return true;
      staged.add(key);
      return false;
    });
    return { ...beat, action: clauses.join("").trim().replace(/[，；]$/u, "") };
  });
  if (beats.some(b => !b.action)) return null;
  const timed = new Set(beats.flatMap(b => b.action.split(/[，。；\n]/u).map(c => c.trim())));
  const keepConstraints = [...constraints].filter(k => !notes.has(k) && (staged.has(k) || !timed.has(k)));
  const sheet = { ...source, beats, keepConstraints };
  return { sheet, postNotes: [...notes] };
}
