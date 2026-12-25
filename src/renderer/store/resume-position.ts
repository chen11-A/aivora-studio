import { StageIdSchema, type ProjectWorkspace, type StageId } from "../../shared/types/domain";

const key = (id: string) => `aivora.resume.v1.${id}`;
type Position = { projectId: string; episodeId: string; shotId: string | null; sceneId: string | null; orderIndex: number | null; stage: StageId };

export function saveResumePosition(ws: ProjectWorkspace, episodeId: string | null, shotId: string | null, stage: StageId): void {
  if (!episodeId || !ws.episodes.some((e) => e.id === episodeId)) return;
  const shot = ws.shots.find((s) => s.id === shotId && s.episodeId === episodeId);
  const value: Position = { projectId: ws.project.id, episodeId, shotId: shot?.id ?? null, sceneId: shot?.sceneId ?? null, orderIndex: shot?.orderIndex ?? null, stage };
  try { localStorage.setItem(key(ws.project.id), JSON.stringify(value)); } catch { /* storage can be unavailable */ }
}

export function readResumePosition(ws: ProjectWorkspace): { episodeId: string; shotId: string | null; stage: StageId; warning: string | null } | null {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key(ws.project.id)) ?? "null");
    if (!raw || typeof raw !== "object") return null;
    const p = raw as Partial<Position>;
    const stage = StageIdSchema.safeParse(p.stage);
    if (p.projectId !== ws.project.id || typeof p.episodeId !== "string" || !stage.success) return null;
    if (!ws.episodes.some((e) => e.id === p.episodeId)) return null;
    const shots = ws.shots.filter((s) => s.episodeId === p.episodeId);
    const exact = shots.find((s) => s.id === p.shotId);
    if (exact || !p.shotId) return { episodeId: p.episodeId, shotId: exact?.id ?? null, stage: stage.data, warning: null };
    const sameScene = shots.filter((s) => s.sceneId === p.sceneId);
    const nearest = typeof p.orderIndex === "number" && Number.isFinite(p.orderIndex)
      ? sameScene.sort((a, b) => Math.abs(a.orderIndex - p.orderIndex!) - Math.abs(b.orderIndex - p.orderIndex!))[0]
      : undefined;
    return { episodeId: p.episodeId, shotId: nearest?.id ?? null, stage: stage.data, warning: nearest ? "上次镜头已删除，已定位同场最近镜头。" : "上次镜头已删除，同场没有可恢复的镜头。" };
  } catch { return null; }
}
