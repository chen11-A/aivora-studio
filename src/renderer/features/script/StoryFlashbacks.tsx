import type { StoryFactProjection } from "@shared/types/story-facts";

export function StoryFlashbacks({ projection, labelEntity }: { projection: StoryFactProjection; labelEntity: (id: string) => string }) {
  return <>
          {projection.flashbacks.length > 0 && (
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 text-[11px]">
              <div className="font-medium text-[var(--text-primary)] mb-1">
                闪回事件（{projection.flashbacks.length} · 不改变当前持有）
              </div>
              <ul className="space-y-1">
                {projection.flashbacks.map((fb) => (
                  <li key={fb.provenance.eventId} className="text-[var(--text-muted)]">
                    序#{fb.provenance.storyOrder} · {fb.subject || labelEntity(fb.object)} · 出处：「
                    {fb.provenance.evidence}」
                  </li>
                ))}
              </ul>
            </div>
          )}
  </>;
}
