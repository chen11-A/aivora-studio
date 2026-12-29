import type { Shot } from "./types/domain";

export const audienceLabels = ["本镜必须交代", "可延后", "禁止提前"] as const;
export function audienceCues(shot: Shot) {
  return (shot.performanceSheet?.keepConstraints ?? []).map(s => s.trim())
    .filter(line => audienceLabels.some(key => line.startsWith(key + "：")));
}

export function audienceReview(shot: Shot): string[] {
  const cues = audienceCues(shot);
  if (!cues.length) return [];
  return [...cues, "审片逐项核对画面、可读文字和实听对白。角色知情不等于观众已知。"];
}
