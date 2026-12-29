import type { GenerationPlan } from "@shared/types/jobs";

export function OutboundReview({ plan }: { plan: GenerationPlan }) {
  const info = plan.outbound;
  if (!info) return null;
  return <details className="text-xs break-all py-1">
    <summary className="cursor-pointer">
      {info.recipient} · 凭据代次 {info.generation} · 预估 {(info.quotedCents / 100).toFixed(2)} 美元
      · 文字及 {info.files.length} 个文件 {info.notice}
      {!!info.reusedTurns?.length && " · 已完成句直接复用，仅发送下方标注的缺句"}
    </summary>
    <p>{plan.modelId} · 确认仅对本次计划有效，准备后 15 分钟到期。</p>
    {info.files.map(path => <p key={path}>{path}</p>)}
    <p className="whitespace-pre-wrap">{plan.lockedInput.finalPrompt}</p>
    {plan.lockedInput.speechTurns?.map((turn, index) => <p key={index}>第 {index + 1} 句 · {info.reusedTurns?.includes(turn.turnId) ? "复用" : "发送"} · {turn.text}</p>)}
  </details>;
}
