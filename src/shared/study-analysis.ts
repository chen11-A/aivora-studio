import { studyInterval, type StudyEdit, type StudyFrameMetrics, type StudyScan, type StudyShot } from "./reference-study";

export type StudyMethod = Pick<StudyEdit, "technique" | "condition" | "counterexample">;
export type StudyPulse = {
  from: number; to: number; peakAt: number; peak: number;
  entered: boolean; openEnd: boolean; across: number[];
};
export type StudyGesture = {
  from: number; to: number; peak: number; last: number; score: number;
  hotspot: number; hold: number;
};
const sec = (value: number) => value.toFixed(3) + " 秒";
const mean = (values: number[]) => Math.round(values.reduce((a, b) => a + b, 0) / values.length);

// An energy run can cross multiple editorial boundaries. Do not split by shots or
// extrapolate silence from a truncated track. Each window represents at most 100 ms.
export function studyPulses(scan: StudyScan, cuts: number[]) {
  const { start, end, rms, audioDuration } = scan;
  const pulses: StudyPulse[] = [];
  const covered = Math.min(end, start + (audioDuration ?? rms.length / 10), start + rms.length / 10);
  if (scan.audioState !== "decoded" || !rms.length) return { pulses, threshold: 0, covered: start };
  const sorted = [...rms].sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.15)]!;
  const threshold = Math.max(0.012, Math.min(floor * 1.8, sorted.at(-1)! * 0.5));
  let current: StudyPulse | undefined;
  for (let i = 0; i < rms.length; i++) {
    const from = start + i / 10, to = Math.min(covered, start + (i + 1) / 10);
    if (to <= from) break;
    const level = rms[i]!;
    if (level < threshold) { current = undefined; continue; }
    if (!current) {
      current = { from, to, peakAt: from, peak: level, entered: i > 0, openEnd: false, across: [] };
      pulses.push(current);
    }
    current.to = to;
    current.openEnd = to >= covered;
    if (level > current.peak) { current.peak = level; current.peakAt = from; }
  }
  for (const p of pulses) p.across = cuts.filter(t => t > p.from && t < p.to);
  return { pulses, threshold, covered };
}

function gestures(scan: StudyScan, metrics: StudyFrameMetrics[], first: number, next: number) {
  const peaks: StudyGesture[] = [];
  const { times, end } = scan;
  let group: StudyGesture | undefined;
  // The first frame of a shot cannot establish a gesture against the previous shot.
  for (let i = first + 1; i < next; i++) {
    const m = metrics[i]!;
    const from = times[i]!, to = times[i + 1] ?? end;
    if (from - times[i - 1]! > 0.15 || to - from > 0.15 || m.changedPercent > 48 ||
      Math.abs(m.light - metrics[i - 1]!.light) > 30) {
      group = undefined;
      continue;
    }
    if (m.localDelta < 20 || m.changedPercent < 1) continue;
    if (!group || from - group.to > 0.12) {
      group = { from, to, peak: i, last: i, score: m.localDelta, hotspot: m.hotspot, hold: 0 };
      peaks.push(group);
    }
    group.last = i;
    group.to = to;
    if (m.localDelta > group.score) {
      group.peak = i;
      group.score = m.localDelta;
      group.hotspot = m.hotspot;
    }
  }
  for (const item of peaks) {
    for (let i = item.last + 1; i < next; i++) {
      const m = metrics[i]!;
      const until = times[i + 1] ?? end;
      if (m.localDelta >= 14 || m.changedPercent > 4 || m.dx || m.dy || until - times[i]! > 0.15 ||
          Math.abs(m.light - metrics[i - 1]!.light) > 8) break;
      item.hold = until - item.to;
    }
  }
  return peaks;
}

function camera(samples: StudyFrameMetrics[]) {
  const moving = samples.slice(1).filter(item => item.dx || item.dy);
  const x = moving.reduce((sum, m) => sum + m.dx, 0);
  const y = moving.reduce((sum, m) => sum + m.dy, 0);
  const total = moving.reduce((sum, m) => sum + Math.abs(m.dx) + Math.abs(m.dy), 0);
  const coherent = moving.length >= 3 && moving.length >= (samples.length - 1) * 0.2 &&
    Math.abs(x) + Math.abs(y) >= total * 0.7;
  const direction = Math.abs(x) >= Math.abs(y) ? (x < 0 ? "左" : "右") : (y < 0 ? "上" : "下");
  return { x, y, pairs: moving.length, coherent,
    cue: coherent ? "纹理整体向" + direction + "移动。查背景是否同向，再判断机位或主体运动。" :
      "没有清楚的同向平移证据。慢移、推拉和机位是否固定需看片。" };
}

export function soundOrder(visual: number, sound: number, precision = 0.1) {
  const d = sound - visual;
  if (Math.abs(d) <= precision + 1e-7) return "起点相近，先后待核";
  return "声音约" + (d < 0 ? "早" : "晚") + sec(Math.abs(d));
}

function pairAction(actions: StudyGesture[], pulses: StudyPulse[]) {
  let nearest: { action: StudyGesture; pulse: StudyPulse; gap: number } | undefined;
  for (const action of actions) for (const pulse of pulses) {
    if (!pulse.entered) continue;
    const gap = action.from - pulse.from;
    if (Math.abs(gap) <= 1.2 && (!nearest || Math.abs(gap) < Math.abs(nearest.gap)))
      nearest = { action, pulse, gap };
  }
  return nearest;
}

function propose(input: {
  flash: boolean; brief: boolean; panels: boolean; long: boolean; moving: boolean;
  bridge: boolean; hold: number; order?: number; relight: boolean; action: boolean;
}): StudyMethod | undefined {
  if (input.flash) return;
  if (input.brief) return { technique: "在两个稳定画面间插入单一可辨的细节，再回接前一动作。",
    condition: "观众已认识该细节，只需再次提醒", counterexample: "首次交代信息或需要读完文字" };
  if (input.panels) return { technique: "保留格框和视线顺序，只让一格发生显著变化。",
    condition: "画面分区明确，注意力需要按顺序移动", counterexample: "格线实际是场景物体或连续运镜的一部分" };
  if ((input.order ?? 0) > 0.1000001) return { technique: "先引入声响，隔一个可感知的停顿，再让画面给出回应。",
    condition: "声源关系经试听确认，反应可以延后", counterexample: "声音是无关底乐或需要同步冲击" };
  if ((input.order ?? 0) < -0.1000001) return { technique: "先让动作可见，再用延后的声音交代结果。",
    condition: "因果清晰，且声响允许延迟", counterexample: "同期对白或接触瞬间的拟音必须同步" };
  if (input.bridge) return { technique: "用同一声源跨过画面剪点，衔接前后两个视角。",
    condition: "试听已证实同一声音延续", counterexample: "场次变化必须以断声交代" };
  if (input.hold >= 0.25) return { technique: "让主要动作先落稳，留出辨认结果的时间，再移交注意力。",
    condition: "观众必须看清动作带来的结果", counterexample: "悬念依赖暂时遮蔽结果" };
  if (input.long && input.action) return { technique: "在同一机位内用局部动作与停顿分段，避免为每次起势切镜。",
    condition: "表演空间清晰且需要保持连续性", counterexample: "关键动作被遮挡或需要另一个视角" };
  if (input.moving) return { technique: "以一致的画面运动方向引导视线，再在目标附近稳定构图。",
    condition: "追随对象和空间方向明确", counterexample: "整体位移来自误混剪点或画面抖动" };
  if (input.relight) return { technique: "利用明暗过渡区分叙事节拍，留足辨认主体的时间。",
    condition: "已核实亮度变化来自有意的调度", counterexample: "亮度变化来自自动曝光或闪屏" };
}

// Narrative cues are calculated against the author's current cuts. Nothing here
// writes observations, marks, scene starts, approvals, or any project state.
export function studyBreakdown(scan: StudyScan, shots: StudyShot[]) {
  const metrics = scan.metrics;
  if (!metrics || metrics.length !== scan.times.length) return;
  const slots = shots.map((_, i) => studyInterval(scan, shots, i));
  const sounds = studyPulses(scan, slots.slice(1).map(s => s.start));
  const rows = slots.map((slot, index) => {
    const { first, next, start, end } = slot;
    const duration = end - start;
    const samples = metrics.slice(first, next);
    const brightness = samples.map(m => m.light);
    const light = mean(brightness);
    const contrast = mean(samples.map(m => m.contrast));
    const side = mean(samples.map(m => m.rightMinusLeft));
    const relight = Math.abs(brightness.at(-1)! - brightness[0]!) >= 30;
    const before = metrics[first - 1], after = metrics[next];
    const brief = duration <= 0.25 && samples.length <= 6;
    const flash = Boolean(brief && before && after && light > 205 && contrast < 38 &&
      light - Math.max(before.light, after.light) >= 50 && Math.abs(before.light - after.light) < 30);
    const panels = samples.length >= 3 && (["vertical", "horizontal"] as const).some(axis =>
      samples.filter(m => m.gutter === axis).length >= samples.length * 0.7);
    const long = duration >= 5;
    const motion = camera(samples);
    const actions = gestures(scan, metrics, first, next);
    const audible = sounds.pulses.filter(p => p.to > start && p.from < end);
    const pair = pairAction(actions.filter(a => a.from < sounds.covered), sounds.pulses);
    const bridge = audible.some(p => p.across.some(t => Math.min(t - p.from, p.to - t) >= 0.1 - 1e-7));
    const hold = Math.max(0, ...actions.map(a => a.hold));
    const previous = slots[index - 1];
    const previousBrief = previous && previous.end - previous.start <= 0.25;
    const low = start - 0.1 >= scan.start && start + 0.1 <= sounds.covered &&
      !sounds.pulses.some(p => p.to > start - 0.1 && p.from < start + 0.1);
    const lightBreak = before && Math.abs(before.light - samples[0]!.light) >= 45;
    const prevDuration = previous ? previous.end - previous.start : 0;
    const paceBreak = prevDuration > 0 && Math.max(prevDuration, duration) >= 2.5 * Math.min(prevDuration, duration);
    const sceneCue = !brief && !previousBrief && lightBreak && (low || paceBreak)
      ? (low ? "明暗跳变且剪点两侧声能偏低" : "明暗跳变且前后镜长悬殊") + "，可核对是否换场。" : undefined;
    const stage = flash ? "疑似闪白，前后亮度接近。核对是否插镜。" :
      brief ? "短片段，逐帧核对插镜与闪变。" :
      panels ? "持续出现内部分隔线，核对漫画分格或实景边缘。" :
      long ? "连续长镜候选，按局部变化核对镜内节拍。" :
      hold >= 0.25 ? "变化后留有平稳段，核对是否在交代结果。" :
      bridge ? "剪点前后声能延续，核对是否以声音连接视角。" :
      relight ? "亮度过渡，核对是否转入另一节拍。" : "叙事作用待作者判读。";
    const method = propose({ flash, brief, panels, long, moving: motion.coherent, bridge, hold,
      order: pair?.gap, relight, action: actions.length > 0 });
    return { ...slot, duration, light, contrast, side, min: Math.min(...brightness), max: Math.max(...brightness),
      brief, flash, panels, long, motion, actions, audible, pair, sceneCue, stage, method };
  });
  return { rows, sounds };
}
