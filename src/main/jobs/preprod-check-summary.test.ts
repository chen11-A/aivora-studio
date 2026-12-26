import { describe, expect, it } from "vitest";
import type { LivePreprodEnrichment } from "./live-preprod-gate";
import { buildPreprodChecks } from "./preprod-check-summary";

function emptyPreprod(overrides?: Partial<LivePreprodEnrichment>): LivePreprodEnrichment {
  return {
    blockingReason: null,
    continuityPromptSuffix: "",
    suppressLipSync: false,
    inheritTailFromShotId: null,
    ...overrides,
  };
}

describe("Ticket A3: Honest visible pre-production checks", () => {
  it("NEVER reports an unevaluated legacy stage gate as passed", () => {
    const checks = buildPreprodChecks({
      kind: "video",
      isPortrait: false,
      scriptStale: false,
      injectedRefs: [],
      missingRequiredRefs: [],
      continuityDirectives: [],
      preprod: emptyPreprod({
        audit: { hasV2PreprodState: false, hasSceneContinuity: false, stageGatePassed: false, stageGateBlocker: null },
      }),
      hasVisualSpec: false,
      storyFactBound: false,
      modelId: "doubao-seedance-2-6-pro",
      modelPolicyNotice: null,
      blockingReason: null,
    });

    const stageCheck = checks.find((c) => c.id === "stage_coordinator")!;
    expect(stageCheck.status).toBe("not_evaluated");
    expect(stageCheck.detail).toContain("未做自动门禁校验");

    const refsCheck = checks.find((c) => c.id === "locked_refs")!;
    expect(refsCheck.status).toBe("not_evaluated");

    const continuityCheck = checks.find((c) => c.id === "continuity_chain")!;
    expect(continuityCheck.status).toBe("not_evaluated");

    const visualCheck = checks.find((c) => c.id === "visual_spec_facts")!;
    expect(visualCheck.status).toBe("not_evaluated");

    const contractCheck = checks.find((c) => c.id === "provider_contract")!;
    expect(contractCheck.status).toBe("passed");
  });

  it("marks stale script, missing locked refs, stage gate blockers, and missing model as blocked with repairStage", () => {
    const checks = buildPreprodChecks({
      kind: "video",
      isPortrait: false,
      scriptStale: true,
      injectedRefs: [],
      missingRequiredRefs: [{ assetId: "c1", kind: "character", name: "林晚", reason: "未锁定真实定妆图" }],
      continuityDirectives: ["当前空间区域：露天码头，不回雨棚"],
      preprod: emptyPreprod({
        audit: {
          hasV2PreprodState: true,
          hasSceneContinuity: true,
          stageGatePassed: false,
          stageGateBlocker: "动态故事板尚未签核通过",
        },
      }),
      hasVisualSpec: true,
      storyFactBound: true,
      modelId: "",
      modelPolicyNotice: null,
      blockingReason: "未绑定可用模型路由",
    });

    expect(checks.find((c) => c.id === "script_sync")).toMatchObject({ status: "blocked", repairStage: "script" });
    expect(checks.find((c) => c.id === "locked_refs")).toMatchObject({ status: "blocked", repairStage: "cast" });
    expect(checks.find((c) => c.id === "stage_coordinator")).toMatchObject({ status: "blocked", repairStage: "cast" });
    expect(checks.find((c) => c.id === "continuity_chain")).toMatchObject({ status: "passed" });
    expect(checks.find((c) => c.id === "visual_spec_facts")).toMatchObject({ status: "passed" });
    expect(checks.find((c) => c.id === "provider_contract")).toMatchObject({ status: "blocked", repairStage: "model_center" });
  });
});
