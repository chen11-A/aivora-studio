import type { Shot } from "./types/domain";

type AudioWindow = { startSec: number; endSec: number; shotId?: string };
type EventShot = Pick<Shot, "id" | "title" | "actionSfxCues">;
export type ActionEvent = {
  shotId: string;
  cueId: string;
  kind: NonNullable<Shot["actionSfxCues"]>[number]["kind"];
  atSec: number;
  volumeDb: number;
};

// Windows are post-transition, in episode time. Only the onset belongs to
// the shot. A sound may ring into the following shot, up to episode end.
export function actionEventTable(shots: readonly EventShot[], windows: readonly AudioWindow[]) {
  const events: ActionEvent[] = [];
  const errors: string[] = [];
  shots.forEach((shot, index) => {
    const win = windows[index];
    for (const cue of shot.actionSfxCues ?? []) {
      const start = win?.startSec ?? NaN;
      const end = win?.endSec ?? NaN;
      const atSec = Math.round((start + cue.offsetSec) * 1000) / 1000;
      if ((win?.shotId !== undefined && win.shotId !== shot.id) || !Number.isFinite(start) ||
          !Number.isFinite(end) || !Number.isFinite(atSec) || start < 0 || cue.offsetSec < 0 ||
          atSec < start || atSec >= end || !Number.isFinite(cue.volumeDb ?? -10)) {
        errors.push("请调整「" + shot.title + "」动作音效 " + cue.kind + "（" + cue.offsetSec +
          " 秒）。起点须在本镜有效区间内，出点不含在内。");
        continue;
      }
      events.push({ shotId: shot.id, cueId: cue.id, kind: cue.kind, atSec,
        volumeDb: Math.min(0, Math.max(-30, cue.volumeDb ?? -10)) });
    }
  });
  return { events, errors };
}

export function requireActionEvents(shots: readonly EventShot[], windows: readonly AudioWindow[]) {
  const { events, errors } = actionEventTable(shots, windows);
  if (errors.length) throw Error(errors.join(" "));
  return events;
}

// Missing starts follow the latest end. An explicit zero is an overlap,
// positive offsets can leave deliberate silence before the next line.
export function speechEventTable(turns: readonly { id: string; offsetSec?: number }[],
  durations: readonly (number | null)[]) {
  let cursor = 0;
  return turns.map(({ id, offsetSec }, index) => {
    const startSec = offsetSec === undefined ? cursor : Math.round(offsetSec * 1000) / 1000;
    const duration = durations[index];
    if (!Number.isFinite(startSec) || startSec < 0 || (offsetSec !== undefined && offsetSec < 0) ||
        !duration || !Number.isFinite(duration) || duration <= 0) throw Error("逐句音频起点或时长无效，请核对。");
    const endSec = startSec + duration;
    cursor = Math.max(cursor, Math.round(endSec * 1000) / 1000);
    return { turnId: id, startSec, endSec };
  });
}
