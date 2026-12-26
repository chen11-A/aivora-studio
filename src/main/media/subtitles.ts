import type { AspectRatio, SubtitleStyle } from "../../shared/types/domain";

export const SUBTITLE_STYLES = ["white", "yellow", "bar", "variety", "karaoke"] as const;

export type SubtitleCueInput = {
  shotId: string;
  start: number;
  end: number;
  speaker: string;
  text: string;
};

export function videoDimensions(aspectRatio: AspectRatio): [number, number] {
  return aspectRatio === "9:16" ? [1080, 1920] : [1920, 1080];
}

/**
 * Ported from aijian-studio/packages/aivora-media/subtitles.mjs.
 * Wraps Chinese/Latin text cleanly at punctuation boundaries.
 */
export function wrapSubtitleText(text: string, limit: number): string[] {
  if (typeof text !== "string" || !Number.isInteger(limit) || limit < 1) {
    throw new Error("文字或行长无效");
  }
  return text
    .replace(/\r/g, "")
    .split("\n")
    .flatMap((paragraph) => {
      const chars = Array.from(paragraph.trim());
      const lines: string[] = [];
      while (chars.length > limit) {
        let cut = limit;
        for (let i = limit - 1; i >= 0; i--) {
          if (/[，。！？；、：,.!?;:]/u.test(chars[i] ?? "")) {
            cut = i + 1;
            break;
          }
        }
        lines.push(chars.splice(0, cut).join(""));
      }
      if (chars.length > 0) lines.push(chars.join(""));
      return lines;
    });
}

export function formatTimestamp(seconds: number, ass: boolean): string {
  const scale = ass ? 100 : 1000;
  const ticks = Math.round(seconds * scale);
  const hours = Math.floor(ticks / (3600 * scale));
  const minutes = Math.floor(ticks / (60 * scale)) % 60;
  const secs = Math.floor(ticks / scale) % 60;
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${ass ? hours : pad(hours)}:${pad(minutes)}:${pad(secs)}${ass ? "." : ","}${pad(ticks % scale, ass ? 2 : 3)}`;
}

export function escapeAssText(text: string): string {
  return text
    .replace(/\\/g, "＼")
    .replace(/\{/g, "｛")
    .replace(/\}/g, "｝")
    .replace(/[\r\n]/g, " ");
}

/**
 * Generates smooth ASS karaoke `\kf<cs>` word/character sweep tags across wrapped lines.
 * Punctuation adds a small natural breath pause; CJK chars and Latin words distribute centiseconds cleanly.
 */
export function buildKaraokeAssText(lines: string[], durationSec: number): string {
  const totalCs = Math.max(10, Math.round(durationSec * 100));
  const tokenizedLines = lines.map((line) => {
    const tokens = escapeAssText(line).match(/[A-Za-z0-9']+|\s+|./gu) ?? [];
    return tokens.map((tok) => {
      const isPunct = /^[，。！？；、：,.!?;:\s]+$/u.test(tok);
      const weight = isPunct ? 0.45 : /^[A-Za-z0-9']+$/.test(tok) ? Math.max(1, tok.length * 0.45) : 1;
      return { tok, weight };
    });
  });

  const totalWeight = Math.max(
    1,
    tokenizedLines.reduce((sum, arr) => sum + arr.reduce((s, x) => s + x.weight, 0), 0),
  );

  let remainingCs = totalCs;
  const flatCount = tokenizedLines.reduce((s, a) => s + a.length, 0);
  let seen = 0;

  return tokenizedLines
    .map((arr) =>
      arr
        .map(({ tok, weight }) => {
          seen += 1;
          const cs =
            seen === flatCount
              ? Math.max(1, remainingCs)
              : Math.max(1, Math.round((weight / totalWeight) * totalCs));
          remainingCs = Math.max(1, remainingCs - cs);
          return `{\\kf${cs}}${tok}`;
        })
        .join(""),
    )
    .join("\\N");
}

export function buildAssHeader(
  aspectRatio: AspectRatio,
  style: SubtitleStyle = "white",
  fontFamily = process.platform === "win32" ? "Microsoft YaHei" : "Noto Sans CJK SC",
): string {
  const [w, h] = videoDimensions(aspectRatio);
  const portrait = aspectRatio === "9:16";
  if (!fontFamily || /[,\r\n]/.test(fontFamily)) {
    throw new Error("字体名称无效");
  }
  const size =
    style === "variety" || style === "karaoke"
      ? portrait
        ? 60
        : 70
      : portrait
        ? 52
        : 56;
  // For karaoke: PrimaryColour = viral gold (#FFD412 -> BGR 0012D4FF), SecondaryColour = crisp white (#FFFFFF)
  const primary =
    style === "karaoke" ? "&H0012D4FF" : style === "yellow" ? "&H0000FFFF" : "&H00FFFFFF";
  const secondary = style === "karaoke" ? "&H00FFFFFF" : "&H000000FF";
  const marginV = portrait ? 380 : 68;
  const borderStyle = style === "bar" ? 3 : 1;
  const outline = style === "variety" || style === "karaoke" ? 5 : 3;
  return (
    `[Script Info]\nScriptType: v4.00+\nPlayResX: ${w}\nPlayResY: ${h}\nWrapStyle: 2\nScaledBorderAndShadow: yes\n\n` +
    `[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n` +
    `Style: Default,${fontFamily},${size},${primary},${secondary},&H00000000,&H80000000,-1,0,0,0,100,100,0,0,${borderStyle},${outline},0,2,48,48,${marginV},1\n\n` +
    `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n`
  );
}

export function generateSubtitles(
  cuesInput: SubtitleCueInput[],
  options: {
    aspectRatio?: AspectRatio;
    style?: SubtitleStyle;
    fontFamily?: string;
    extraAssEvents?: string[];
  } = {},
): { srt: string; ass: string; cueCount: number; hasAssEvents: boolean } {
  const aspectRatio = options.aspectRatio ?? "16:9";
  const style = options.style ?? "white";
  const header = buildAssHeader(aspectRatio, style, options.fontFamily);
  const limit = aspectRatio === "9:16" ? 16 : 22;

  const cues = cuesInput
    .map((cue) => {
      if (
        !Number.isFinite(cue.start) ||
        !Number.isFinite(cue.end) ||
        cue.start < 0 ||
        cue.end - cue.start < 0.01
      ) {
        throw new Error("镜头台词时间范围无效");
      }
      return { ...cue, lines: wrapSubtitleText(cue.text, limit) };
    })
    .filter((cue) => cue.lines.length > 0)
    .sort((a, b) => a.start - b.start);

  const srt = cues
    .map(
      (cue, idx) =>
        `${idx + 1}\n${formatTimestamp(cue.start, false)} --> ${formatTimestamp(cue.end, false)}\n${cue.lines.join("\n")}\n`,
    )
    .join("\n");

  const dialogueEvents = cues.map((cue) => {
    const body =
      style === "karaoke"
        ? buildKaraokeAssText(cue.lines, cue.end - cue.start)
        : cue.lines.map(escapeAssText).join("\\N");
    return `Dialogue: 0,${formatTimestamp(cue.start, true)},${formatTimestamp(cue.end, true)},Default,${escapeAssText(cue.speaker).replace(/,/g, "，")},0,0,0,,${body}\n`;
  });

  const extraEvents = (options.extraAssEvents ?? []).map((ev) => (ev.endsWith("\n") ? ev : `${ev}\n`));
  const ass = header + dialogueEvents.join("") + extraEvents.join("");

  return {
    srt,
    ass,
    cueCount: cues.length,
    hasAssEvents: cues.length > 0 || extraEvents.length > 0,
  };
}
