import type { Shot } from "@shared/types/domain";
import { compileContactAction } from "@shared/contact-action";

type Blocking = NonNullable<Shot["spatialBlocking"]>;
export function TechniqueStageCheck({ shot, blocking }: { shot: Shot; blocking: Blocking }) {
  const t = shot.performanceSheet?.technique;
  if (!t) return null;
  const plan = t.purpose === "prop" ? compileContactAction(shot) : null;
  const actors = blocking.actors;
  const present = new Set(actors.map(actor => actor.assetId));
  const missing = shot.characterAssetIds.filter(id => !present.has(id));
  return <details className="border-b p-2 text-xs" open>
    <summary>本镜技法 · 在当前沙盘复核</summary>
    {t.eventId && <p>技法应用记录 {t.eventId.slice(0, 8)} · 仅供本剧追踪</p>}
    <p>{t.instruction}</p><p>{t.spatialCheck}</p>
    <p>起止机位视场 {blocking.cameraStart.fovDeg}° → {blocking.cameraEnd.fovDeg}°。
      本镜 {shot.characterAssetIds.length} 位角色，{missing.length} 位尚未摆入。</p>
    {t.purpose === "glance" && actors.length < 2 && <p>缺少对方站位，无法核对双人视线。</p>}
    {plan?.relevant && <p>手纸动作可解析 {plan.steps.length} 步。{plan.gaps.join("；")}</p>}
    <p>此处为本地核对，不代表生成模型已采用机位或动作。</p>
  </details>;
}
