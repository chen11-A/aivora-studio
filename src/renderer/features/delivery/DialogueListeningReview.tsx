import { useState } from "react";
import { listeningLines, listeningShots, type EpisodeReviewInput } from "@shared/dialogue-listening";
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
  const reviews = shots.map(shot => ({ shot, lines: listeningLines(shot) }));
  const heardShotIds = reviews.filter(review => review.lines.every(line => heard.has(line.key))).map(review => review.shot.id);
  const heardTurnKeys = reviews.flatMap(review => review.lines).filter(line => line.multi && heard.has(line.key)).map(line => line.key);
  return (
    <div className="flex flex-col gap-2 text-[11px] min-w-0">
      {shots.length > 0 && <>
        <p>请原速试听当前版本的试片，逐句核对说话人、台词和句尾。自动检查能发现静音和部分持续底噪，环境声也可能通过。听不清或只听到杂音时请勿勾选。</p>
        <div className="max-h-36 overflow-y-auto space-y-1">
          {reviews.flatMap(({ shot, lines }) => lines.map((line, index) => (
            <label key={line.key} className="flex gap-2 items-start cursor-pointer">
              <input type="checkbox" data-testid="heard-dialogue" disabled={disabled} checked={heard.has(line.key)}
                onChange={event => {
                  const checked = event.currentTarget.checked;
                  setHeard(previous => {
                    const next = new Set(previous);
                    if (checked) next.add(line.key);
                    else next.delete(line.key);
                    return next;
                  });
                }} />
              <span className="break-words">第 {ordered.indexOf(shot) + 1} 镜{line.multi ? ` · 第 ${index + 1} 句` : ""} 已听清并核对全句{shot.lipsyncRequired ? "，逐帧复核口型同步" : ""} · {line.label}</span>
            </label>
          )))}
        </div>
      </>}
      <button type="button" data-testid={testId} disabled={disabled || heardShotIds.length !== shots.length}
        className="btn-secondary h-7 px-2 text-[11px] justify-center disabled:opacity-50"
        onClick={() => onConfirm({ projectId: workspace.project.id, episodeId, expectedSnapshotDigest: digest, heardShotIds, heardTurnKeys })}>
        {label}
      </button>
    </div>
  );
}
