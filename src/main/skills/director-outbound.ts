import type { ProjectWorkspace } from "../../shared/types/domain";
import type { ModelCenterSnapshot } from "../../shared/types/provider";
import { getProjectBudgetSummary } from "../jobs/budget-policy";
import { gptCatalogEvidence } from "../jobs/gpt-catalog-gate";
import { textOutboundScope } from "../jobs/outbound-check";
import { assertOutboundRights } from "../storage/outbound-rights";
import type { ProjectStore } from "../storage/project-store";

export function directorScope(ws: ProjectWorkspace, episodeId: string) {
  const episode = ws.episodes.find(e => e.id === episodeId);
  if (!episode) throw Error("拆镜分集已变化。");
  const assets = ws.assets.filter(a => a.kind === "character" || a.kind === "scene");
  return textOutboundScope([episode.title, episode.scriptText, ...assets.map(a => a.name)], {
    kinds: ["text"], assetIds: assets.map(a => a.id),
  });
}

// Keep this observation out of the content cache key. A catalogue refresh must
// stop pending dispatches without invalidating a completed scene's reply.
export function directorCatalog(state: ModelCenterSnapshot) {
  const route = state.routing.script;
  if (!route) throw Error("请先选择导演文字模型。");
  const evidence = gptCatalogEvidence(state, route, "script");
  const view = route.source === "provider" ? state.providers.find(p => p.id === route.sourceId) : undefined;
  return JSON.stringify([evidence, view?.catalogCheckedAt, view?.catalogError, view?.catalogModels]);
}

export function guardAgent(projects: ProjectStore, ws: ProjectWorkspace, episodeId: string) {
  const id = ws.project.id;
  const scope = directorScope(ws, episodeId);
  const basis = JSON.stringify(ws);
  const expires = Date.now() + 15 * 60_000;
  let revision: number | undefined;
  return (prompt?: string) => {
    if (Date.now() >= expires || JSON.stringify(projects.openProject(id)) !== basis)
      throw Error("作品已变化或拆镜确认已过期，请重新核对。");
    revision = projects.withProjectDb(id, db => {
      const current = assertOutboundRights(db, id, prompt ? textOutboundScope([prompt], scope) : scope, revision);
      const budget = getProjectBudgetSummary(db, id);
      if (budget.creditsOnly) throw Error("仅用赠金时无法核实 CLI 资金来源，已停止。");
      if (budget.hardFreeze || budget.remainingCents === 0) throw Error("作品预算冻结或已用尽，已停止 CLI 拆镜。");
      return current;
    });
  };
}
