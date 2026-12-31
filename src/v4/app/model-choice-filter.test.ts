import { describe, expect, it } from "vitest";
import { OMNI_MODEL_ID } from "../providers/omni-input";
import {
  compatibleRouteChoices, compatibleRouteDraftReason, listedRouteChoices, routeDraftReason,
  type AccountView, type RouteView,
} from "./provider-settings-contract";

const now = Date.UTC(2026, 11, 9);
function account(provider: AccountView["scope"]["provider"], ids: string[]): AccountView {
  return {
    scope: { provider, accountId: provider, credentialRevision: "rev", billingScope: "unverified", remoteProjectId: "project" },
    label: "fixture", checkedAt: now,
    models: ids.map(id => ({ id, status: "listed-only", version: null, methods: [] })),
  };
}

describe("model choices in the desktop UI", () => {
  it("shows only the exact Google video adapter ID while leaving independent providers intact", () => {
    const google = { ...account("google", ["veo-3", OMNI_MODEL_ID, OMNI_MODEL_ID + "-preview", "gemini-3-pro"]), videoOnly: true };
    const ark = account("volcengine", ["doubao-seedance-2"]);
    const choices = compatibleRouteChoices([google, ark], "video", now);
    expect(choices.map(item => item.model.id)).toEqual([OMNI_MODEL_ID, "doubao-seedance-2"]);
    expect(compatibleRouteChoices([google], "director", now)).toEqual([]);
    expect(compatibleRouteChoices([account("google", ["veo-3"])], "video", now)).toEqual([]);
    expect(listedRouteChoices([google], "video", now)).toHaveLength(4);
  });

  it("keeps general GPT image input families and snapshots, excluding unrelated or unpriced variants", () => {
    const supported = ["gpt-4.1", "gpt-4.1-2025-04-14", "gpt-4.1-mini", "gpt-4o-mini", "gpt-4o-2024-11-20", "gpt-5-nano"];
    const other = ["text-embedding-3-small", "gpt-4o-mini-tts", "gpt-4o-audio-preview", "gpt-4o-realtime-preview",
      "gpt-5-codex", "gpt-4.1-unknown", "gpt-image-1", "unclassified-model", "gpt-4o-mini-transcribe"];
    const openai = account("openai", [...other, ...supported]);
    const snapshot = structuredClone(openai);
    expect(compatibleRouteChoices([openai], "vision", now).map(({ model }) => model.id)).toEqual(supported);
    // Discovery keeps the server response intact. The list always excludes the blocked transcribe family.
    const listed = listedRouteChoices([openai], "director", now).map(({model}) => model.id);
    expect(openai.models.map(m=>m.id)).toContain("gpt-4o-mini-transcribe");
    expect(listed).not.toContain("gpt-4o-mini-transcribe");
    expect(listed).toEqual([...other.filter(id => id !== "gpt-4o-mini-transcribe"), ...supported]);
    expect(compatibleRouteChoices([openai], "director", now).map(({model}) => model.id)).toEqual(supported);
    expect(openai).toEqual(snapshot);
  });

  it("preserves the saved route, with an explicit compatibility warning and the original expiry rules", () => {
    const saved: RouteView = { accountId: "openai", credentialRevision: "rev", task: "vision", modelId: "gpt-4o-mini-tts" };
    const openai = account("openai", [saved.modelId, "gpt-4.1-mini"]);
    expect(routeDraftReason([openai], saved, now)).toBeNull();
    expect(compatibleRouteDraftReason([openai], saved, now)).toContain("兼容性待核");
    expect(compatibleRouteDraftReason([openai], saved, now + 1800000)).toContain("过期");
    expect(compatibleRouteDraftReason([openai], { ...saved, modelId: "gpt-4.1-mini" }, now)).toBeNull();
    expect(compatibleRouteDraftReason([], saved, now)).toContain("原账户不存在");
  });

  it("does not reintroduce a retired snapshot or invent a new account capability", () => {
    const retired = account("openai", ["gpt-4.1-mini"]);
    const models = retired.models.map(model => ({ ...model, shutdownDate: new Date(now).toISOString() }));
    expect(compatibleRouteChoices([{ ...retired, models }], "vision", now)).toEqual([]);
    expect(compatibleRouteChoices([account("google", ["gpt-4.1"])], "vision", now)).toEqual([]);
  });
});
