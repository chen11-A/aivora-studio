import { useState } from "react";
import { listeningShots, type EpisodeReviewInput } from "@shared/dialogue-listening";
import { computeEpisodeExportSnapshotDigest } from "@shared/studio-truth";
import type { ProjectWorkspace } from "@shared/types/domain";

type Props = {
  workspace: ProjectWorkspace;
  episodeId: string;
  disabled: boolean;
  testId: string;
  label: string;
  onConfirm: (input: EpisodeReviewInput) => void;
};

export function DialogueListeningReview(props: Props) {
  const digest = computeEpisodeExportSnapshotDigest(props.workspace, props.episodeId);
  return <ListeningChecklist key={props.workspace.project.id + digest} {...props} digest={digest} />;
}

function ListeningChecklist({ workspace, episodeId, digest, disabled, label, testId, onConfirm }: Props & { digest: string }) {
  const [heard, setHeard] = useState<Set<string>>(() => new Set());
  const shots = listeningShots(workspace, episodeId);
  const ordered = workspace.shots.filter(s => s.episodeId === episodeId).sort((a,b) => a.orderIndex - b.orderIndex);
  const heardShotIds = shots.filter(s => heard.has(s.id)).map(s => s.id);
  return (
    <div className="flex flex-col gap-2 text-[11px] min-w-0">
      {shots.length > 0 && <>
        <p>请试听试片，逐镜核对说话人、台词和句尾。自动检查能发现静音和部分持续底噪，环境声也可能通过。听不清或只听到杂音时请勿勾选。</p>
        <div className="max-h-36 overflow-y-auto space-y-1">
          {shots.map(shot => (
            <label key={shot.id} className="flex gap-2 items-start cursor-pointer">
              <input type="checkbox" data-testid="heard-dialogue" disabled={disabled} checked={heard.has(shot.id)}
                onChange={event => {
                  const checked = event.currentTarget.checked;
                  setHeard(previous => {
                    const next = new Set(previous);
                    if (checked) next.add(shot.id);
                    else next.delete(shot.id);
                    return next;
                  });
                }} />
              <span className="break-words">第 {ordered.indexOf(shot) + 1} 镜已听清并核对全句 · {shot.dialogueTurns?.length
                ? shot.dialogueTurns.map(t => [t.speaker, t.text].filter(Boolean).join(" ")).join(" / ")
                : [shot.speaker, shot.dialogue].filter(Boolean).join(" ")}</span>
            </label>
          ))}
        </div>
      </>}
      <button type="button" data-testid={testId} disabled={disabled || heardShotIds.length !== shots.length}
        className="btn-secondary h-7 px-2 text-[11px] justify-center disabled:opacity-50"
        onClick={() => onConfirm({ projectId: workspace.project.id, episodeId, expectedSnapshotDigest: digest, heardShotIds })}>
        {label}
      </button>
    </div>
  );
}
