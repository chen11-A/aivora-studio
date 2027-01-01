import { canonicalJson } from "../core/json";
import { applyProductionCommand } from "../core/production-state";
import type { ProjectContent } from "../core/types";
import { compileTimeline, type TimelineDocument } from "../timeline";
import { adoptedTimeline } from "./room-cut-timeline";
import { roomCutWindows, type RoomCutCommand } from "./room-cut";

/** Same assembly for a throwaway native preview and the writer transaction.
 * Only the final timeline and take selections are editable here. */
export function applyRoomCut<T>(content: ProjectContent<T>, command: RoomCutCommand) {
  const original = content as unknown as ProjectContent<TimelineDocument>;
  const windows = roomCutWindows(original, command);
  const next = {
    ...original,
    production: {
      ...original.production,
      takeSelections: original.production.takeSelections.map(s => ({ ...s })),
    },
  };
  const before = compileTimeline(original.timeline);
  let cursor = before.totalTicks;
  for (const { take, sourceInTick, sourceOutTick } of windows) {
    let timeline = adoptedTimeline(next, take.shotId, take.assetId, { id: take.id, sourceInTick, sourceOutTick });
    if (timeline.audioMode === "mixed") {
      timeline = { ...timeline, tracks: timeline.tracks.map(t => t.kind !== "video" ? t : {
        ...t, clips: t.clips.map(c => c.id !== take.shotId ? c : { ...c, audio: { participation: "mute" as const } }),
      }) };
    }
    const placement = timeline.tracks.find(t => t.kind === "video")?.clips.at(-1);
    if (placement?.takeId !== take.id || placement.timelineStartTick !== cursor) throw Error("剪辑起点已变，不能改动原有片段。");
    if (!applyProductionCommand(next, { type: "adoptShotTake", takeId: take.id, timeline }))
      throw Error("已采用的镜头不能重复入片。");
    cursor += sourceOutTick - sourceInTick;
  }
  const after = compileTimeline(next.timeline);
  if (after.totalTicks !== cursor || before.videoSpans.length + windows.length !== after.videoSpans.length ||
      canonicalJson(before.videoSpans) !== canonicalJson(after.videoSpans.slice(0, before.videoSpans.length)) ||
      canonicalJson(before.audioSpans) !== canonicalJson(after.audioSpans))
    throw Error("原有剪点、原声或独立音轨发生变化，未应用试剪。");
  original.timeline = next.timeline;
  original.production.takeSelections = next.production.takeSelections;
}
