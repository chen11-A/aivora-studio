import type { DirectorRequestRecord } from "@shared/director-v33-types";
import type { reviewPropContinuity } from "@shared/prop-continuity";
import type { DirectorProposal } from "@shared/types/jobs";

type Props = {
  proposal: DirectorProposal;
  requests?: DirectorRequestRecord[];
  review: ReturnType<typeof reviewPropContinuity> | null;
};

export function DirectorEvidence({ proposal, requests, review }: Props) {
  const offline = proposal.sourceMode === "offline_preview";
  const rhythm = offline ? proposal.grounding?.warnings.filter((line) =>
    line.startsWith("合镜前") || line.startsWith("建议导演复核")) : undefined;
  return (
    <section className="shrink-0 space-y-2 text-[11px] text-[var(--text-secondary)]">
      {rhythm?.map((message) => <p key={message}>{message}</p>)}
      {requests?.length ? (
        <details data-testid="director-evidence" className="rounded-lg border border-[var(--border-subtle)] p-2.5">
          <summary className="cursor-pointer font-medium">查看分镜输入、模板与原回复（{requests.length} 份）</summary>
          <p className="mt-2">以下为当前作品保存的文本。外部交接仅记录导出指令和导入内容，无法核实网页实际输入。</p>
          {requests.map(({ range, systemPrompt, userPrompt, rawReply, template, reused, ledgerId, handoff }, i) => (
            <details key={i} className="my-2 border-t border-[var(--border-subtle)] pt-2">
              <summary className="cursor-pointer">
                {range} · {handoff ? "外部交接" : reused ? "复用已保存的结果" : "本次请求"} ·{" "}
                {template ? template.name + " v" + template.version : "未附加分镜模板"}
              </summary>
              {template && <p className="my-1 break-all">分镜 · {template.id} · SHA-256 {template.sha256}</p>}
              {ledgerId && <p>关联账目 {ledgerId}</p>}
              {[[ "系统指令", systemPrompt ], [ "分镜输入", userPrompt ], [ "原始回复", rawReply || "此旧记录未保存原文" ]].map(
                ([label, text]) => text && <div key={label} className="mt-1.5">
                  <strong>{label}</strong>
                  <pre className="max-h-56 select-text overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--bg-inset)] p-2">{text}</pre>
                </div>,
              )}
            </details>
          ))}
        </details>
      ) : null}
      {review && review.errors.map((item, index) => (
        <p key={index} role="alert" className="text-[var(--accent-danger-text)]">{item.message}</p>
      ))}
      {review && review.evidence.length > 0 && (
        <details data-testid="director-prop-evidence" className="rounded-lg border border-[var(--border-subtle)] p-2.5">
          <summary className="cursor-pointer font-medium">逐镜道具入出态和交接依据（{review.evidence.length} 条）</summary>
          <p className="mt-2">按分集和镜头顺序核对，剧本明确标出的回忆单独计算。前集出态只在本地核对。未标明的倒叙、同名物件和人物身份请人工复核。</p>
          <ol className="max-h-56 overflow-y-auto">
            {review.evidence.map((row, i) => (
              <li className="mt-1.5 border-t border-[var(--border-subtle)] pt-1.5" key={i}>
                <span>{[row.episode, row.scene, row.shot, row.timeline, row.edge].filter(Boolean).join(" / ")}</span>
                <strong className="ml-2">{row.propName} · {row.state}</strong>
                {row.basis && <p>交接依据 · {row.basis}</p>}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}
