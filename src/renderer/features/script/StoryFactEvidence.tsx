import { factBasisName } from "../../../shared/story-fact-evidence";
import { resolveStoryEntityLabel } from "../../../shared/story-fact-prompt";
import type { ProjectWorkspace } from "../../../shared/types/domain";
import type { StoryFactProjection, StoryFactProvenance } from "../../../shared/types/story-facts";
import type { useStoryFactSelectionPanel } from "./useStoryFactSelectionPanel";

export function StoryBasisPicker({ model }: {
  model: NonNullable<ReturnType<typeof useStoryFactSelectionPanel>>;
}) {
  const { sourceBasis, setSourceBasis, visualSource, evidenceKey, invalidBasis } = model;
  return (
    <div className="space-y-1">
      <label className="block">依据类型
        <select aria-label="依据类型" className="input-field" value={sourceBasis}
          onChange={e => setSourceBasis(e.target.value)}>
          <option value="confirmed">作者确认的文本或设定</option>
          <option value="inference">作者推断 · 仅本地备忘</option>
          {invalidBasis && <option disabled value={sourceBasis}>原采用版本已变化，请重选</option>}
          {visualSource
            ? <option value={evidenceKey}>已采用画面 V{visualSource.take.versionNumber} · {visualSource.take.id}</option>
            : <option disabled>来源镜头暂无可用的已采用画面</option>}
        </select>
      </label>
      <p className="text-[11px] text-[var(--text-muted)]">
        {sourceBasis === "inference"
          ? "推断仅保留在台账，不参与状态推导，也不作为模型上下文。"
          : sourceBasis === "confirmed"
            ? "文本依据独立于选版。记录画面观察时请先选来源镜头，再指定已采用画面。"
            : "按采用版与裁点核对。换版、换文件或改裁点后须复核，未采用的候选不作为依据。"}
      </p>
    </div>
  );
}

export function StoryEvidenceTrail({ trail, projection, workspace }: {
  trail: StoryFactProvenance[]; projection: StoryFactProjection; workspace: ProjectWorkspace;
}) {
  const label = (value: string) => resolveStoryEntityLabel(value, workspace.assets);
  return (
    <ol className="space-y-1 text-[11px] text-[var(--text-muted)]">
      {trail.map(item => {
        const event = projection.events.find(record => record.id === item.eventId)?.event;
        const episode = workspace.episodes.find(e => e.id === item.sourceEpisodeId)?.title ?? item.sourceEpisodeId;
        const scene = workspace.scenes.find(s => s.id === item.sourceSceneId)?.title ?? item.sourceSceneId;
        const shot = workspace.shots.find(s => s.id === item.sourceShotId)?.title ?? item.sourceShotId;
        const source = [episode, scene, shot, item.sourceTakeId].filter(Boolean).join(" / ");
        const change = event && ["possession", "handover", "return"].includes(event.kind)
          ? [event.kind === "return" ? "归还" : event.kind === "handover" ? "转手" : "持有",
              event.fromHolder && label(event.fromHolder) + " →", label(event.holder),
              ({ left: "左手", right: "右手", both: "双手", unknown: "手别未知" })[event.hand],
            ].filter(Boolean).join(" ")
          : item.kind === "lie" ? "谎言" : item.kind === "knowledge" ? "获知" : "真相";
        return (
          <li key={item.eventId} className="break-words">
            #{item.storyOrder} · {change} · {factBasisName(item.basis)}{item.stale && " · 待复核"}
            <div>{source} · 「{item.evidence}」</div>
          </li>
        );
      })}
    </ol>
  );
}

export function StoryTruths({ projection, workspace }: {
  projection: StoryFactProjection; workspace: ProjectWorkspace;
}) {
  return (
    <>
      {projection.warnings.map((warning, i) =>
        <p key={i} className="text-[11px] text-[var(--accent-amber-text)]">{warning}</p>)}
      {!!projection.truths?.length && (
        <div data-testid="story-truths" className="rounded border border-[var(--border-subtle)] p-2 space-y-2">
          <p className="font-medium">故事真相 · 角色是否知情须另有证据</p>
          {projection.truths.map(item => <div key={item.provenance.eventId}>
            {item.subject}
            <StoryEvidenceTrail workspace={workspace} projection={projection} trail={[item.provenance]} />
          </div>)}
        </div>
      )}
    </>
  );
}
