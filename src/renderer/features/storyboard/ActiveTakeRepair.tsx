import { useState } from "react";
import { isVideoMediaPath } from "@shared/media-selection";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { DirectorAssistantPanel } from "../script/DirectorAssistantPanel";

export function ActiveTakeRepair({ workspace, shot }: { workspace: ProjectWorkspace; shot: Shot }) {
  const [selected, select] = useState<string | null>(null);
  const take = workspace.takes.find(t => t.shotId === shot.id && t.id === shot.selectedVideoTakeId &&
    t.kind === "video" && !t.rejected && isVideoMediaPath(t.mediaPath) && t.mediaSha256);
  if (!take) return null;
  const active = selected === take.id;
  return <div className="flex flex-col gap-2">
    <button type="button" data-testid="btn-repair-active-take" aria-expanded={active}
      className="btn-secondary h-8 text-xs" onClick={() => select(active ? null : take.id)}>
      {active ? "收起本镜返修" : "就此版本和 AI 修改"} · v{take.versionNumber}
    </button>
    {active && <DirectorAssistantPanel key={take.id} workspace={workspace}
      episodeShots={[shot]} candidateTakeId={take.id} />}
  </div>;
}
