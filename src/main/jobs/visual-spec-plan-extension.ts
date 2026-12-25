import { evaluateTakeVisualSpecNotice } from "../../shared/visual-spec-freshness";
import {
  formatVisualSpecNotice,
  getEffectiveVisualSpecDigest,
  resolveEffectiveVisualSpec,
} from "../skills/visual-spec-snapshot";
import { getTakeVisualSpecProvenance } from "../storage/visual-spec-store";
import type { PlanExtension } from "./plan-extension";

export { getEffectiveVisualSpecDigest, resolveEffectiveVisualSpec };

/**
 * R51 PlanExtension:
 * - Attaches the effective visual spec digest into `extraInputHashParts` and emits a non-blocking `notice`.
 * - NEVER returns a `blockingReason` and NEVER invalidates existing takes.
 */
export function createVisualSpecPlanExtension(): PlanExtension {
  return {
    id: "v33-story-visual-spec",
    afterBuild: (ctx) => {
      if (!ctx.shot || ctx.isPortrait || ctx.kind === "speech") return null;
      const spec = resolveEffectiveVisualSpec(ctx.workspace, ctx.shot.id, {
        projects: ctx.projects,
      });
      if (spec.layers.length === 0) return null;

      const notices: string[] = [];
      const baseNotice = formatVisualSpecNotice(spec);
      if (baseNotice) notices.push(baseNotice);

      const selectedTakeId =
        ctx.kind === "video"
          ? ctx.shot.selectedVideoTakeId
          : ctx.shot.selectedImageTakeId;
      if (selectedTakeId) {
        const provenance = ctx.projects.withProjectDb(ctx.workspace.project.id, (db) =>
          getTakeVisualSpecProvenance(db, selectedTakeId),
        );
        const advisory = evaluateTakeVisualSpecNotice({
          currentDigest: spec.digest,
          currentLayerCount: spec.layers.length,
          provenance,
        });
        if (advisory.notice) {
          notices.push(advisory.notice);
        }
      }

      return {
        blockingReason: null,
        notice: notices.join(" "),
        extraInputHashParts: {
          visualSpecDigest: spec.digest,
          visualSpecLayers: spec.layers.map(
            (layer) => `${layer.scope}:${layer.scopeId}:v${layer.revision}:${layer.contentSha256.slice(0, 8)}`,
          ),
        },
      };
    },
  };
}
