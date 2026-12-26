import type { ShotPerformanceSheet } from "./types/performance-sheet";

type Technique = NonNullable<ShotPerformanceSheet["technique"]>;
export const checks = {
  prop: "核对遮挡边、手指接触点与道具离开顺序，移动前必须可见接触依据。",
  reaction: "核对触发方、受影响主体和反应落点，触发时刻不能晚于反应。",
  glance: "按当前机位核对双方站位、视线落点和轴线，反打不翻转人物身体左右。",
  animation: "对照起势和收势构图，核对关键姿态可辨、背景稳定与遮挡顺序。",
  sound: "核对人物到声源方向与反应落点，声音先后须在时间轴实听。",
} satisfies Record<Technique["purpose"], string>;

export function techniqueLine(t: Technique) {
  // Only the author's newly written shot direction may leave the workstation.
  return "本镜技法：" + t.instruction;
}

export function techniqueIssue(t: Technique, projectId: string, shotId: string) {
  if (t.projectId !== projectId || t.shotId !== shotId)
    return "技法来自其他作品或镜头，请为当前镜头重新核对并应用。";
  if (t.spatialCheck !== checks[t.purpose] ||
      /[\\/\r\n<>]|(?:https?|data|file|blob):|\.(?:mp4|webm|mkv|mov|m4v|wav|jpg|png)\b/i.test(t.instruction))
    return "请仅写本镜原创指令，移除路径、链接、标记或多行内容。";
  return null;
}

/** Only whole rows are evidence. Never take a substring inside a ban, note or heading. */
export function hasTailAction(text: string, instruction: string) {
  const expected = instruction.trim();
  return text.split(/\r?\n/).some(row => {
    const match = /^\d+(?:\.\d+)?–\d+(?:\.\d+)?秒，(.+)$/u.exec(row.trim());
    return match?.[1]?.trim() === expected;
  });
}

export function hasTechniqueEvidence(text: string, sheet: ShotPerformanceSheet) {
  const t = sheet.technique;
  if (!t) return true;
  const lines = new Set(text.split(/\r?\n/).map(row => row.trim()));
  const instruction = t.instruction.trim();
  if (lines.has(techniqueLine(t)) || lines.has(instruction)) return true;
  if (lines.has("[单镜表演单 · 仅末段]")) return hasTailAction(text, instruction);
  return sheet.beats.some((beat, idx) => {
    if (beat.action.trim() !== instruction) return false;
    const prefix = beat.timeRange?.trim() ? beat.timeRange.trim() + "｜" : (idx + 1) + ". ";
    return lines.has(prefix + instruction);
  });
}
