import { isEpisodeFrozen } from "../../shared/rework-impact";
import type { ProjectWorkspace } from "../../shared/types/domain";

export function assertOrderEditable(ws: ProjectWorkspace, episodeId: string, order: string[]) {
  if (isEpisodeFrozen(ws, episodeId)) throw new Error("分集已签核或冻结，不能重排。");
  const current = ws.shots.filter(s => s.episodeId === episodeId)
    .sort((a,b) => a.orderIndex - b.orderIndex || a.id.localeCompare(b.id));
  if (current.some((s, i) => s.locked && order[i] !== s.id))
    throw new Error("重排会移动锁定镜头，请先解锁。");
}

export function assertMoveEditable(ws: ProjectWorkspace, id: string, direction: "up" | "down") {
  const shot = ws.shots.find(s => s.id === id);
  if (!shot) throw new Error("镜头不存在");
  const ids = ws.shots.filter(s => s.episodeId === shot.episodeId)
    .sort((a,b) => a.orderIndex - b.orderIndex || a.id.localeCompare(b.id)).map(s => s.id);
  const i = ids.indexOf(id), j = i + (direction === "up" ? -1 : 1);
  if (ids[j]) [ids[i], ids[j]] = [ids[j]!, id];
  assertOrderEditable(ws, shot.episodeId, ids);
}
