import { repairAdvice, repeatedRepair } from "@shared/repair-triage";
import type { Shot } from "@shared/types/domain";
import { useStudioStore } from "../../store/useStudioStore";

export function RepairTriage({ projectId, shot, issues, ranges = [], priority }: {
  projectId: string; shot: Shot; issues: string[]; ranges?: string[]; priority?: string;
}) {
  const ws = useStudioStore(s => s.workspace);
  const stop = ws?.project.id === projectId && repeatedRepair(projectId, shot, ws.takes);
  const tips = repairAdvice(issues.join("。")).filter(t => !priority || t.kind === "口型" || t.kind === "接缝");
  const turns = shot.dialogueTurns ?? [];
  const off = shot.audioMode === "ambient_plus_vo" || (turns.length > 0 && turns.every(t => t.isOffScreen));
  return (
    <section className="space-y-1 rounded border border-[var(--border-subtle)] p-2" data-testid="repair-triage">
      <strong>最小返修建议 · 待作者确认</strong>
      {stop && <p role="alert">{stop}</p>}
      <p>{ranges.length ? "仅核对 " + ranges.join("、") : "请先定位异常帧和区域，暂不扩大到整镜。"}</p>
      {priority && <p>{priority}</p>}
      {!priority && !tips.length && <p>缺少可分类的偏差，请先记下画面实见和时间。</p>}
      {tips.map(t => <p key={t.kind}>{t.kind} · {t.kind === "口型" && off
        ? "先复听画外音，不给反应人物补口型。" : t.advice}</p>)}
      <p>计划发声人 · {turns.length ? turns.map((t, i) =>
        `${i + 1}. ${t.speaker || "待核"}（${t.isOffScreen ? "画外" : "核对是否出镜"}）`
      ).join("、") : shot.speaker || "未指定"}{off && " · 画外音"}</p>
      <p>结合原声核对实际发声人。画外音或反应镜无需对口型，抽帧不能确认同步。</p>
      <p>原声和剪点保留。建议不会自动修改、发送或采用，执行前仍需确认。</p>
    </section>
  );
}
