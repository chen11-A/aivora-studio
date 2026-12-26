import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { AllowedContinuityChangeKindSchema } from "../../shared/types/continuity";
import { DirectorProposalSchema } from "../../shared/types/jobs";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { parseDirectorProposalJson } from "./director-prompt";
import { DirectorService } from "./director-service";

const script = "她从柜台走到窗边，停下脚步。";
const change = { summary: "走到窗边", fromValue: "柜台", toValue: "窗边", storyJustification: script };
const model = "gpt-6.3-astra";
const reply = (kind: string, summary = change.summary) => JSON.stringify({ scenes: [{ title: "店内", shots: [{
  title: "到窗边", visualPrompt: script, sourceExcerpt: script, scale: "中景", cameraMove: "固定",
  durationSec: 4, videoPlanMode: "paid_video", allowedChanges: [{ ...change, summary, kind }],
}] }] });
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

// Only the Responses transport is simulated. Use local fixtures for the account, catalog and project.
function fixture(raw: string, text = script) {
  const root = mkdtempSync(join(tmpdir(), "director-change-"));
  const projects = new ProjectStore(join(root, "ws"));
  const config = new GlobalConfigStore(join(root, "config"), createSecretVault({
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi",
    encryptString: value => Buffer.from(value), decryptString: value => value.toString(),
  }));
  cleanups.push(() => { projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); });
  config.saveOAuthSession({
    providerId: "chatgpt-web", status: "connected", accountLabel: "fixture", models: [model],
    catalog: { names: { [model]: model }, fetchedAt: new Date().toISOString(), listedCount: 1,
      imageInputs: { [model]: "unknown" } },
    sessionPayload: {
      email: null, subject: "fixture", clientId: "fixture", scopes: ["openid", "resource.invoke", "chatgpt.tokens.use.direct"],
      accessToken: "fake-test", refreshToken: "fake-test", expiresAtMs: Date.now() + 3_600_000,
    },
  });
  config.updateRouting({ ...config.getSnapshot().routing,
    script: { source: "oauth", sourceId: "chatgpt-web", modelId: model } });
  const sent: { model: string; instructions: string }[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    expect(String(url)).toBe("https://api.openai.com/v1/responses");
    sent.push(JSON.parse(String(init?.body)));
    const delta = JSON.stringify({ type: "response.output_text.delta", delta: raw });
    return new Response('data: ' + delta + '\n\ndata: {"type":"response.completed"}\n\n',
      { headers: { "Content-Type": "text/event-stream" } });
  };
  const service = new DirectorService(projects, config, new OAuthManager(config, async () => undefined, fetcher), fetcher);
  const ws = projects.createProject({ name: "拆镜变更", aspectRatio: "16:9", initialScript: text });
  const ids = { projectId: ws.project.id, episodeId: ws.episodes[0]!.id, mode: "ai" as const };
  return { service, ids, sent, shots: () => projects.openProject(ids.projectId).shots };
}

it("keeps the original Responses text and needs approval before persisting character movement as position_change", async () => {
  const raw = reply("character_movement");
  const { service, ids, sent, shots } = fixture(raw);
  const before = shots();
  const result = await service.proposeSplit(ids);
  expect(result.ok, result.message).toBe(true);
  expect(sent[0]!.model).toBe(model);
  for (const kind of AllowedContinuityChangeKindSchema.options) expect(sent[0]!.instructions).toContain(kind);
  expect(sent[0]!.instructions).toContain("不能转为旁白");
  const proposal = result.proposal!;
  const normalized = [{ ...change, kind: "position_change" }];
  expect(proposal.scenes[0]!.shots[0]!.allowedChanges).toEqual(normalized);
  const inspection = service.inspectProposal({ ...ids, proposal });
  expect(inspection.requests?.map(request => request.rawReply)).toEqual([raw]);
  expect(inspection.normalizations).toContainEqual(expect.objectContaining({
    originalValue: "character_movement", replacementValue: "position_change",
  }));
  const denied = service.applyProposal({ ...ids, proposal });
  expect(denied.ok).toBe(false);
  expect(denied.message).toContain("原值和替代值");
  expect(shots()).toEqual(before);
  const applied = service.applyProposal({ ...ids, proposal, allowNormalizations: true });
  expect(applied.ok, applied.message).toBe(true);
  const saved = shots().find(s => s.title === "到窗边")!;
  expect(saved.continuityPlan?.allowedChanges).toEqual(normalized);
  expect(saved.performanceSheet?.allowedChanges).toEqual(normalized);
  expect(sent).toHaveLength(1);
});

it.each([false, true])("stops unknown changes without automatic retry or shot writes (scene chunks %s)", async chunks => {
  const { service, ids, sent, shots } = fixture(reply("character_swap"), chunks ? script + "\n她回到柜台。" : script);
  const before = shots();
  const sceneDrafts = chunks ? [0, 1].map(i => ({
    id: "d" + i, title: "第" + (i + 1) + "场", locationName: "", summary: "", paragraphStart: i,
    paragraphEnd: i, charCount: 10, estimatedShots: 1, warnings: [],
  })) : undefined;
  const result = await service.proposeSplit({ ...ids, sceneDrafts });
  expect(result.ok).toBe(false);
  expect(result.proposal).toBeUndefined();
  expect(result.message).toContain("第 1 场第 1 镜的 allowedChanges[0].kind");
  expect(result.message).toContain("character_swap");
  expect(result.message).toContain("position_change");
  expect(result.message).not.toContain("拆小后重试");
  expect(shots()).toEqual(before);
  expect(sent).toHaveLength(1);
});

it("accepts only the exact inbound alias, keeps strict storage types and still validates the rest of each change", () => {
  expect(DirectorProposalSchema.safeParse(JSON.parse(reply("character_movement"))).success).toBe(false);
  for (const kind of [" character_movement", "CHARACTER_MOVEMENT", "other_movement"])
    expect(() => parseDirectorProposalJson(reply(kind), model)).toThrow("allowedChanges[0].kind");
  expect(() => parseDirectorProposalJson(reply("character_movement", ""), model)).toThrow();
  for (const kind of AllowedContinuityChangeKindSchema.options) {
    const shot = parseDirectorProposalJson(reply(kind), model).scenes[0]!.shots[0]!;
    expect(shot.allowedChanges).toEqual([{ ...change, kind }]);
    expect(shot.normalizationWarnings).toEqual([]);
  }
});
