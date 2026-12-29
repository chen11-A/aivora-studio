import type { RenderPlan, TimelineDocument } from "./document";
import { compileTimeline, validateDialogueDucking } from "./document";

export const DUCK_ATTACK_SAMPLES = 5760; // 120 ms at 48k
export const DUCK_RELEASE_SAMPLES = 12000; // 250 ms at 48k
export const DUCK_GAIN_DB = -9;
export const DUCK_AMPLITUDE = 10 ** (DUCK_GAIN_DB / 20);
export interface DialogueDuckingEvidence {
  readonly mode: "declared-dialogue-placement";
  readonly attenuationDb: typeof DUCK_GAIN_DB;
  readonly attackSamples: typeof DUCK_ATTACK_SAMPLES;
  readonly releaseSamples: typeof DUCK_RELEASE_SAMPLES;
  readonly ranges: readonly { readonly startSample: number; readonly endSample: number }[];
}

/** Half-open independent dialogue placements, not voice activity detection.
 * Merge nearby ranges so intersecting attack/release windows never stack or pump.
 * Muted dialogue (gain 0) does not trigger. No native voice detection.
 */
export function compileDialogueDucking(plan: Pick<RenderPlan, "dialogueDucking" | "audioSpans" | "totalAudioSamples48k">): DialogueDuckingEvidence | undefined {
  validateDialogueDucking(plan.dialogueDucking);
  if (!plan.dialogueDucking) return;
  const ranges: { startSample: number; endSample: number }[] = [];
  const spans = plan.audioSpans.filter(s => s.role === "dialogue" && s.gain > 0)
    .map(s => ({ startSample: s.timelineStartTick / 5, endSample: s.timelineEndTick / 5 }))
    .sort((a, b) => a.startSample - b.startSample);
  for (const range of spans) {
    if (!Number.isSafeInteger(range.startSample) || !Number.isSafeInteger(range.endSample) ||
        range.startSample < 0 || range.endSample <= range.startSample || range.endSample > plan.totalAudioSamples48k) {
      throw new Error("对白优先区间不在有效音频样本网格");
    }
    const previous = ranges.at(-1);
    if (previous && range.startSample - previous.endSample <= DUCK_ATTACK_SAMPLES + DUCK_RELEASE_SAMPLES) {
      previous.endSample = Math.max(previous.endSample, range.endSample);
    } else ranges.push(range);
  }
  return Object.freeze({ mode: "declared-dialogue-placement", attenuationDb: DUCK_GAIN_DB,
    attackSamples: DUCK_ATTACK_SAMPLES, releaseSamples: DUCK_RELEASE_SAMPLES,
    ranges: Object.freeze(ranges.map(r => Object.freeze(r))) });
}

export function setDialogueDucking(document: TimelineDocument, enabled: boolean): TimelineDocument {
  if (typeof enabled !== "boolean") throw new Error("对白优先开关无效");
  const next = { ...document };
  if (enabled) next.dialogueDucking = true;
  else delete next.dialogueDucking;
  compileTimeline(next);
  return next;
}
