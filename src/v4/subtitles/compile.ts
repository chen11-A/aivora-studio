import { isRetimed, originalSpan, mapSourceRangeToPresentation, requireTick, ticksPerFrame, TICKS_PER_SECOND, TICKS_PER_AUDIO_SAMPLE,
  type RenderPlan, type TimelineTrack } from "../timeline";
import type { SubtitleCue, SubtitleDocument, SubtitleIssue, SubtitleLine, SubtitlePlan, SubtitleVariant } from "./types";

function nonempty(value: string, label: string): void {
  if (typeof value !== "string" || !value.trim() || /\0/u.test(value)) throw new Error(`${label}不能为空`);
}
function range(start: number, end: number): void {
  requireTick(start, "字幕入点"); requireTick(end, "字幕出点");
  if (end <= start) throw new RangeError("时间区间必须非空");
}
function checkVariant(item: SubtitleVariant): void {
  nonempty(item.language, "语种"); nonempty(item.text, "字幕");
  requireTick(item.revision, "字幕修订");
  if (typeof item.manual !== "boolean") throw new Error("字幕修订来源无效");
  if (item.voice) {
    nonempty(item.voice.assetId, "配音素材"); range(item.voice.sourceInTick, item.voice.sourceOutTick);
    if (item.voice.sourceInTick % TICKS_PER_AUDIO_SAMPLE || item.voice.sourceOutTick % TICKS_PER_AUDIO_SAMPLE) {
      throw new Error("配音源区间必须对齐 48kHz 样本网格");
    }
  }
}

export function validateSubtitleDocument(doc: SubtitleDocument): void {
  if (doc.version !== 1 || !Array.isArray(doc.lines)) throw new Error("字幕文档格式无效");
  nonempty(doc.language, "当前语种");
  if(doc.wordHighlightApprovals!==undefined){
    if(!Array.isArray(doc.wordHighlightApprovals))throw new Error("逐词高亮审批格式无效");
    const approved=new Set<string>();
    for(const item of doc.wordHighlightApprovals){
      for(const value of [item.lineId,item.language,item.characterId])nonempty(value,"逐词高亮审批身份");
      if(!/^[a-f0-9]{64}$/u.test(item.recordId)||!/^[a-f0-9]{64}$/u.test(item.bindingId))throw new Error("逐词高亮证据摘要无效");
      const key=JSON.stringify([item.lineId,item.language]);if(approved.has(key))throw new Error("同一字幕语种高亮审批重复");approved.add(key);
    }
  }
  const ids = new Set<string>();
  for (const line of doc.lines) {
    for (const item of [line.id, line.beatId, line.shotId, line.originClipId, line.videoAssetId, line.sourceText]) nonempty(item, "字幕来源");
    if (line.takeId !== undefined) nonempty(line.takeId, "候选 ID");
    if (ids.has(line.id)) throw new Error("字幕行 ID 重复");
    ids.add(line.id); range(line.sourceInTick, line.sourceOutTick);
    if (!Array.isArray(line.variants)) throw new Error("缺少语种版本");
    const languages = new Set<string>();
    for (const variant of line.variants) {
      checkVariant(variant);
      if (languages.has(variant.language)) throw new Error("同一字幕语种重复");
      languages.add(variant.language);
    }
  }
}

export function selectSubtitleLanguage(doc: SubtitleDocument, language: string): SubtitleDocument {
  const next = { ...doc, language }; validateSubtitleDocument(next); return next;
}
export function setSubtitleVariant(doc: SubtitleDocument, lineId: string, variant: SubtitleVariant, expectedRevision?: number): SubtitleDocument {
  validateSubtitleDocument(doc); checkVariant(variant);
  const line = doc.lines.find((item) => item.id === lineId);
  if (!line) throw new Error("字幕行不存在");
  const previous = line.variants.find((item) => item.language === variant.language);
  if (previous && (expectedRevision !== previous.revision || variant.revision !== previous.revision + 1)) throw new Error("字幕修订已变更");
  if (!previous && (expectedRevision !== undefined || variant.revision !== 0)) throw new Error("新语种字幕从修订 0 开始");
  if (previous?.manual && !variant.manual) throw new Error("自动结果不可覆盖人工字幕修订");
  const next = { ...doc, lines: doc.lines.map((item) => item.id === lineId
    ? { ...item, variants: [...item.variants.filter((v) => v.language !== variant.language), variant] } : item) };
  validateSubtitleDocument(next); return next;
}

function mapLine(line: SubtitleLine, variant: SubtitleVariant, plan: RenderPlan): SubtitleCue[] {
  const segments: SubtitleCue[] = [];
  for (const picture of plan.videoSpans) {
    const span=originalSpan(picture);
    if ((span.originClipId ?? span.clipId) !== line.originClipId ||
        (span.shotId ?? span.clipId) !== line.shotId ||
        span.assetId !== line.videoAssetId || (line.takeId !== undefined && span.takeId !== line.takeId)) continue;
    const mapped = mapSourceRangeToPresentation(span, line.sourceInTick, line.sourceOutTick);
    if (!mapped) continue;
    const { sourceInTick, sourceOutTick, startTick, endTick } = mapped;
    const last = segments.at(-1);
    // Split without moving does not create two separately timed repetitions of one line.
    if (last && last.endTick === startTick && last.sourceOutTick === sourceInTick) {
      segments[segments.length - 1] = { ...last, endTick, sourceOutTick };
    } else segments.push({ lineId: line.id, beatId: line.beatId, shotId: line.shotId, clipId: span.clipId,
      language: variant.language, text: variant.text, startTick, endTick, sourceInTick, sourceOutTick });
  }
  return segments;
}

/** Readability is an editorial heuristic, not a measured font or speech verification. */
function readability(cue: SubtitleCue, plan: RenderPlan): SubtitleIssue[] {
  const result: SubtitleIssue[] = [];
  const charCount = Array.from(cue.text.replace(/\s/gu, "")).length;
  const seconds = (cue.endTick - cue.startTick) / TICKS_PER_SECOND;
  const cjk = /^(zh|ja|ko)(-|$)/iu.test(cue.language);
  const maxChars = cjk ? (plan.width < plan.height ? 16 : 22) : (plan.width < plan.height ? 27 : 42);
  const lines = cue.text.split("\n");
  if (charCount / seconds > (cjk ? 9 : 17)) result.push({ lineId: cue.lineId, severity: "warning", code: "reading-speed", message: "字幕可能来不及阅读，请核对语速与停留时间。" });
  if (lines.length > 2 || lines.some((line) => Array.from(line).length > maxChars)) result.push({ lineId: cue.lineId, severity: "warning", code: "safe-area", message: "字幕可能超出安全区，请手动调整分行或字体。" });
  return result;
}

export function subtitleTimelineBasis(plan: RenderPlan): string {
  return JSON.stringify([plan.width, plan.height, plan.frameRate.num, plan.frameRate.den, plan.totalTicks,
    plan.videoSpans.map((span) => [span.clipId, span.originClipId ?? span.clipId, span.shotId ?? span.clipId,
      span.takeId ?? null, span.assetId, span.sourceInTick, span.sourceOutTick, span.timelineStartTick, span.timelineEndTick, span.retime ?? null, span.transitionIn ?? null,
      ...(span.lockedSource?[span.lockedSource]:[])])]);
}

export function compileSubtitles(doc: SubtitleDocument, plan: RenderPlan): SubtitlePlan {
  validateSubtitleDocument(doc);
  const cues: SubtitleCue[] = [], issues: SubtitleIssue[] = [];
  const frameTicks = ticksPerFrame(plan.frameRate);
  for (const line of doc.lines) {
    const variant = line.variants.find((item) => item.language === doc.language);
    if (!variant) { issues.push({ lineId: line.id, code: "missing-variant", severity: "error", message: "当前语种缺少字幕版本，未自动替换。" }); continue; }
    const mapped = mapLine(line, variant, plan);
    if (!mapped.length) { issues.push({ lineId: line.id, code: "missing-anchor", severity: "warning", message: "字幕的素材/放置已退出剪辑或被替换，保留原始修订待复核。" }); continue; }
    if (mapped.length !== 1 || mapped[0]!.sourceInTick !== line.sourceInTick || mapped[0]!.sourceOutTick !== line.sourceOutTick) issues.push({
      lineId: line.id, code: "trimmed-cue", severity: "warning", message: "剪点改变了字幕区间，请检查剩余台词。原字幕未覆盖。",
    });
    for (const cue of mapped) {
      if (plan.videoSpans.some((span) => isRetimed(span.retime) && cue.startTick < span.timelineEndTick && cue.endTick > span.timelineStartTick)) {
        issues.push({ lineId: line.id, code: "retimed-cue", severity: "warning", message: "字幕按变速画面采样映射，需复核真实对白与阅读时间。" });
      }
      if (Math.ceil(cue.startTick / frameTicks) >= Math.ceil(cue.endTick / frameTicks)) {
        issues.push({ lineId: line.id, code: "no-frame", severity: "error", message: "字幕区间没有可见帧。" }); continue;
      }
      cues.push(cue); issues.push(...readability(cue, plan));
    }
  }
  cues.sort((a, b) => a.startTick - b.startTick || a.endTick - b.endTick);
  let lastEnd = 0;
  for (const cue of cues) {
    if (cue.startTick < lastEnd) issues.push({ lineId: cue.lineId, code: "overlap", severity: "error", message: "同一语种字幕重叠。" });
    lastEnd = Math.max(lastEnd, cue.endTick);
  }
  return { language: doc.language, timelineBasis: subtitleTimelineBasis(plan), frameRate: { ...plan.frameRate }, totalTicks: plan.totalTicks,
    width: plan.width, height: plan.height, cues, issues };
}

export interface MeasuredVoiceAsset {
  readonly id: string;
  readonly kind: string;
  readonly durationTick?: number;
}
/** Produces independent voice tracks, never implicitly mixes/replaces native audio.
 * Caller applies in one explicit mixed/tracks timeline update; compileTimeline checks double voice.
 */
export function compileVoiceTracks(doc: SubtitleDocument, plan: RenderPlan, assets: readonly MeasuredVoiceAsset[]): TimelineTrack[] {
  const compiled = compileSubtitles(doc, plan);
  if (compiled.issues.some((issue) => issue.severity === "error")) throw new Error("字幕计划存在错误");
  const result: TimelineTrack[] = [];
  for (const line of doc.lines) {
    const variant = line.variants.find((v) => v.language === doc.language);
    if (!variant?.voice) continue;
    const voice = variant.voice;
    const asset = assets.find((item) => item.id === voice.assetId);
    if (!asset || asset.kind !== "audio" || !Number.isSafeInteger(asset.durationTick) || voice.sourceOutTick > asset.durationTick!) {
      throw new Error("缺少实测配音素材或超出源时长");
    }
    const cues = compiled.cues.filter((cue) => cue.lineId === line.id);
    if (cues.length !== 1 || cues[0]!.sourceInTick !== line.sourceInTick || cues[0]!.sourceOutTick !== line.sourceOutTick) {
      throw new Error("剪点修改后必须复核配音，不自动截断实际音频");
    }
    const cue = cues[0]!;
    if (plan.videoSpans.some((span) => isRetimed(span.retime) && cue.startTick < span.timelineEndTick && cue.endTick > span.timelineStartTick)) {
      throw new Error("变速或定格后必须复核实际配音，不自动改变语速或对齐");
    }
    const start = Math.ceil(cue.startTick / TICKS_PER_AUDIO_SAMPLE) * TICKS_PER_AUDIO_SAMPLE;
    if (start + voice.sourceOutTick - voice.sourceInTick > cue.endTick) throw new Error("真实配音时长超出字幕计划，请延长镜头或重新对齐");
    result.push({ id: `subtitle-voice:${line.id}`, kind: "audio", clips: [{
      id: `subtitle-voice-clip:${line.id}`, assetId: voice.assetId, sourceInTick: voice.sourceInTick,
      sourceOutTick: voice.sourceOutTick, timelineStartTick: start, audioRole: "dialogue", gain: 1,
    }] });
  }
  return result;
}
