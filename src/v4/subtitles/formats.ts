import { frameToTick, ticksPerFrame, TICKS_PER_SECOND } from "../timeline";
import type { SubtitlePlan, TimedText } from "./types";

function normalize(input: string): string {
  return input.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").trim();
}
function fromTimestamp(input: string, separator: "," | ".", digits: 2 | 3): number {
  const match = new RegExp(`^(\\d+):([0-5]\\d):([0-5]\\d)[${separator}](\\d{${digits}})$`, "u").exec(input.trim());
  if (!match) throw new Error(`无效字幕时间戳：${input}`);
  const unit = 10 ** digits;
  const units = (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])) * unit + Number(match[4]);
  const ticks = units * (TICKS_PER_SECOND / unit);
  if (!Number.isSafeInteger(ticks)) throw new RangeError("字幕时间戳超出范围");
  return ticks;
}
function validText(startTick: number, endTick: number, text: string): TimedText {
  if (endTick <= startTick || !text.trim() || text.includes("\0")) throw new Error("字幕区间或文本无效");
  return { startTick, endTick, text };
}

/** Plain UTF-8 SRT cues; these are unbound text, not proven spoken lines. */
export function parseSrt(input: string): TimedText[] {
  const value = normalize(input);
  if (!value) return [];
  return value.split(/\n[\t ]*\n+/u).map((block) => {
    const lines = block.split("\n");
    if (!/^\d+$/u.test(lines.shift()?.trim() ?? "")) throw new Error("SRT 缺少序号");
    const time = lines.shift()?.split("-->") ?? [];
    if (time.length !== 2) throw new Error("SRT 缺少时间范围");
    return validText(fromTimestamp(time[0]!, ",", 3), fromTimestamp(time[1]!, ",", 3), lines.join("\n"));
  });
}

/** Extract plain timed dialogue from an ASS file. Styling/effects aren't silently interpreted. */
export function parseAss(input: string): TimedText[] {
  let events = false;
  let format: string[] = [];
  const result: TimedText[] = [];
  for (const line of normalize(input).split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) { events = trimmed.toLowerCase() === "[events]"; continue; }
    if (!events) continue;
    if (/^Format:/iu.test(trimmed)) {
      format = trimmed.slice(trimmed.indexOf(":") + 1).split(",").map((x) => x.trim().toLowerCase());
      if (format.at(-1) !== "text") throw new Error("ASS Events 的末列必须为 Text");
    }
    if (!/^Dialogue:/iu.test(trimmed)) continue;
    if (!format.includes("start") || !format.includes("end") || !format.includes("text")) throw new Error("ASS 缺少 Events 格式");
    const rest = line.slice(line.indexOf(":") + 1).trimStart();
    const values = rest.split(",");
    if (values.length < format.length) throw new Error("ASS Dialogue 字段不足");
    const get = (key: string): string => values[format.indexOf(key)] ?? "";
    const rawText = values.slice(format.length - 1).join(",");
    if (/[{}]/u.test(rawText) || /\\(?![Nn])/u.test(rawText) || get("effect").trim()) {
      throw new Error("ASS 包含未支持的定位、特效或样式标签，请显式转换为纯文字");
    }
    result.push(validText(fromTimestamp(get("start"), ".", 2), fromTimestamp(get("end"), ".", 2),
      rawText.replace(/\\[Nn]/gu, "\n")));
  }
  return result;
}

function timestamp(units: number, digits: 2 | 3, separator: "," | "."): string {
  const perSecond = 10 ** digits;
  const seconds = Math.floor(units / perSecond);
  const pad = (num: number, size = 2) => String(num).padStart(size, "0");
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}${separator}${pad(units % perSecond, digits)}`;
}
/** Pick quantized boundaries after the last inactive frame and at/before first active frame.
 * This preserves membership at presentation frame timestamps even for fractional rates.
 */
function quantized(cue: TimedText, plan: SubtitlePlan, digits: 2 | 3): [number, number] {
  const period = ticksPerFrame(plan.frameRate), unit = TICKS_PER_SECOND / 10 ** digits;
  if (period < unit) throw new Error("字幕格式时间精度不足以区分当前视频相邻帧");
  const at = (tick: number) => Math.floor(frameToTick(Math.ceil(tick / period), plan.frameRate) / unit);
  const start = at(cue.startTick), end = at(cue.endTick);
  if (end <= start) throw new Error("字幕没有可见帧");
  return [start, end];
}
function ready(plan: SubtitlePlan): void {
  if (plan.issues.some((issue) => issue.severity === "error")) throw new Error("字幕计划有错误，需先修正");
}
export function exportSrt(plan: SubtitlePlan): string {
  ready(plan);
  return plan.cues.map((cue, i) => {
    const [start, end] = quantized(cue, plan, 3);
    if (/\n\s*\n/u.test(cue.text)) throw new Error("SRT 字幕不能包含空白段落");
    return `${i + 1}\n${timestamp(start, 3, ",")} --> ${timestamp(end, 3, ",")}\n${cue.text}`;
  }).join("\n\n") + (plan.cues.length ? "\n" : "");
}
export interface AssStyleOptions { width: number; height: number; fontName?: string }
export function exportAss(plan: SubtitlePlan, options: AssStyleOptions): string {
  ready(plan);
  const { width, height, fontName = "Noto Sans CJK SC" } = options;
  if (width !== plan.width || height !== plan.height || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) throw new Error("字幕与画面尺寸不一致");
  if (!fontName.trim() || /[,\r\n{}\\\0]/u.test(fontName)) throw new Error("字体名称无效");
  const size = Math.max(12, Math.round(Math.min(width, height) * 0.047));
  const mx = Math.round(width * 0.09), mv = Math.round(height * (width < height ? 0.2 : 0.08));
  const header = [
    "[Script Info]", "ScriptType: v4.00+", `PlayResX: ${width}`, `PlayResY: ${height}`, "WrapStyle: 0", "ScaledBorderAndShadow: yes",
    "", "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,${fontName},${size},&H00FFFFFF,&H00FFFFFF,&H00111111,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,${mx},${mx},${mv},1`,
    "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  const events = plan.cues.flatMap((cue) => {
    if (/[{}\\\r]/u.test(cue.text)) throw new Error("字幕含 ASS 控制字符，请使用普通文字或导出 SRT");
    const event=(startTick:number,endTick:number,text:string)=>{
      const [start,end]=quantized({startTick,endTick,text:cue.text},plan,2);
      return `Dialogue: 0,${timestamp(start, 2, ".")},${timestamp(end, 2, ".")},Default,,0,0,0,,${text.replace(/\n/gu, "\\N")}`;
    };
    if(!cue.wordHighlights?.length)return [event(cue.startTick,cue.endTick,cue.text)];
    const rows:string[]=[],period=ticksPerFrame(plan.frameRate);
    let lastTick=cue.startTick,lastText=0;
    const plain=(start:number,end:number)=>{if(Math.ceil(start/period)<Math.ceil(end/period))rows.push(event(start,end,cue.text));};
    for(const word of cue.wordHighlights){
      if(![word.startTick,word.endTick,word.textStart,word.textEnd].every(Number.isSafeInteger)||word.startTick<lastTick||word.endTick<=word.startTick||word.endTick>cue.endTick||word.textStart<lastText||word.textEnd<=word.textStart||word.textEnd>cue.text.length||Math.ceil(word.startTick/period)>=Math.ceil(word.endTick/period))throw new Error("逐词高亮时序或文字边界无效");
      plain(lastTick,word.startTick);
      const highlighted=cue.text.slice(0,word.textStart)+"{\\c&H00FFFF&}"+cue.text.slice(word.textStart,word.textEnd)+"{\\c&HFFFFFF&}"+cue.text.slice(word.textEnd);
      rows.push(event(word.startTick,word.endTick,highlighted));lastTick=word.endTick;lastText=word.textEnd;
    }
    plain(lastTick,cue.endTick);
    return rows;
  });
  return [...header, ...events].join("\n") + "\n";
}
