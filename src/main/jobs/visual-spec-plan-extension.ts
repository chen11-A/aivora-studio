import { evaluateTakeVisualSpecNotice } from "../../shared/visual-spec-freshness";
import {
  formatVisualSpecNotice, formatVisualSpecPromptBlock,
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
    detectDrift: ({ plan, shot, workspace }) => {
      if (!shot || plan.kind === "speech" || plan.assetId || plan.lockedInput.seamContinuationOverride) return [];
      const spec = resolveEffectiveVisualSpec(workspace, shot.id);
      const digest = spec.origins?.length ? spec.digest : undefined;
      return digest === plan.visualSpec?.digest ? [] : ["生效视觉规范或样张"];
    },
    afterBuild: (ctx) => {
      if (!ctx.shot || ctx.isPortrait || ctx.kind === "speech") return null;
      const spec = resolveEffectiveVisualSpec(ctx.workspace, ctx.shot.id, {
        projects: ctx.projects, specs: ctx.visualSpecs,
      });
      if (!spec.origins?.length) return null;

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

      const promptSuffix = "\n" + formatVisualSpecPromptBlock(spec);
      const visualSpec = {
        digest: spec.digest, promptSuffix,
        snapshotJson: JSON.stringify({
          origins: spec.origins, effective: spec.effective, digest: spec.digest,
          references: spec.references.map(({ assetId, fileSha256 }) => ({ assetId, fileSha256 })),
        }),
      };
      return {
        blockingReason: null, promptSuffix,
        notice: notices.join(" "),
        extraInputHashParts: { visualSpecDigest: spec.digest, visualSpec },
      };
    },
  };
}
