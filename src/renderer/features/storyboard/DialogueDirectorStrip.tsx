import { useMemo } from "react";
import { evaluateTwoPersonDialogueScene } from "@shared/dialogue-scene-director";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { useStudioStore } from "../../store/useStudioStore";

export function DialogueDirectorStrip({
  workspace,
  shot,
}: {
  workspace: ProjectWorkspace;
  shot: Shot;
}) {
  const editShot = useStudioStore((s) => s.editShot);
  const showToast = useStudioStore((s) => s.showToast);

  const shotIssues = useMemo(
    () =>
      evaluateTwoPersonDialogueScene(workspace, shot.episodeId).filter(
        (issue) => issue.shotId === shot.id,
      ),
    [workspace, shot.episodeId, shot.id],
  );

  if (shotIssues.length === 0) return null;

  return (
    <details
      data-testid="dialogue-director-strip"
      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2 text-[11px] text-[var(--text-secondary)]"
    >
      <summary className="cursor-pointer font-medium text-[var(--text-primary)] select-none">
        双人对白导演提示（{shotIssues.length} 项）
      </summary>
      <ul className="mt-1.5 space-y-1.5">
        {shotIssues.map((issue) => (
          <li
            key={issue.id}
            className="border-t border-[var(--border-subtle)]/60 pt-1.5 flex flex-col gap-1"
          >
            <div className={issue.severity === "warn" ? "text-[var(--accent-amber-ink)] font-medium" : "text-[var(--text-primary)]"}>
              {issue.message}
            </div>
            <div className="text-[10px] text-[var(--text-muted)]">{issue.suggestion}</div>
            {issue.recommendedJcutSec !== undefined && (
              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="btn-apply-dialogue-jcut"
                  disabled={Boolean(shot.locked)}
                  onClick={() => {
                    editShot({ shotId: shot.id, audioJcutSec: issue.recommendedJcutSec });
                    showToast(`已对本镜应用 ${issue.recommendedJcutSec}s J-Cut 声先画后`);
                  }}
                  className="btn-secondary h-6 px-2 text-[10px] disabled:opacity-40 cursor-pointer"
                >
                  一键应用 {issue.recommendedJcutSec}s J-Cut
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
