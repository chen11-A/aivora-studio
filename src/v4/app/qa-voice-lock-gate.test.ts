import {fixtureGrant} from "../providers/funding-test-fixture";
import { it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ProviderSettingsStore } from "./provider-settings";
import { dispatchCloudCharacterVoice } from "./cloud-audio-gateway";
import { RuntimeStore } from "../providers";
import { createProject, type ProjectCommand } from "../core";
import { compileTimeline, type TimelineDocument } from "../timeline";
it.each([
    ["unsupported explicit", undefined, "NeverAvailable", false, ""],
    ["unsupported lock", "RetiredVoice", undefined, false, ""],
    ["no choice", undefined, undefined, false, ""],
    ["explicit available", undefined, "Kore", true, "Kore"],
    ["supported lock", "Aoede", undefined, true, "Aoede"],
] as const)("unavailable choice cannot silently post or reserve: %s", async (name, locked, explicit, permit, expected) => {
    const root = mkdtempSync(join(tmpdir(), "aivora-independent-voice-")), stagingRoot = join(root, "stage");
    const rt = new RuntimeStore(join(root, "runtime.sqlite"),fixtureGrant);
    const globalNet = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw Error("unexpected network"); });
    const repo = createProject(join(root, "project"), { title: "voice-gate", scriptText: "甲：你好。", episodes: [{ id: "e", title: "E" }], timeline: { frameRate: { num: 24, den: 1 }, version: 1, width: 64, height: 64, audioMode: "native", tracks: [] } as TimelineDocument }, compileTimeline);
    try {
        const settings = new ProviderSettingsStore(rt, { secureStorageAvailable: () => true, encryptSecret: x => "TEST:" + x, decryptSecret: x => x.replace(/^TEST:/, ""), transport: async () => Response.json({ models: [{ name: "models/gemini-3.8-flash-tts", version: "3.8", supportedGenerationMethods: ["generateContent"] }] }) });
        const { accounts } = await settings.request({ kind: "saveProviderAccount", provider: "google", label: "isolated QA-only", remoteProjectId: "not-a-project", apiKey: "not-a-secret" });
        const accountId = accounts[0]!.scope.accountId;
        await settings.request({ kind: "discoverProviderModels", accountId });
        await settings.request({ kind: "chooseProviderRoute", task: "voice", accountId, modelId: "gemini-3.8-flash-tts" });
        await settings.request({ kind: "setAccountFundingPolicy", accountId, fundingTier: "tier2_isolated_grant", grantCeilingMicrosUsd: 1000000, billingScope: "test-only" });
        const execute = (command: ProjectCommand<TimelineDocument>) => repo.execute({ command, expectedRevision: repo.snapshot().revision, operationId: randomUUID() });
        const sr = repo.snapshot().film.scriptRevision;
        execute({ type: "setFilmOutline", outline: { id: "o", scriptRevision: sr, scenes: [{ id: "s", title: "scene", episodeId: "e" }], beats: [{ id: "b", sceneId: "s", kind: "dialogue", text: "你好。", speakerId: "a", sourceStart: 0, sourceEnd: 5 }], entities: [{ id: "a", kind: "character", name: "甲" }] } });
        execute({ type: "addDirectorProposal", proposal: { id: "p", scriptRevision: sr, outlineId: "o", shots: [{ id: "shot", sceneId: "s", title: "S", beatIds: ["b"], lines: [{ beatId: "b", speakerId: "a", text: "你好。" }], durationTick: 240000, referenceEntityIds: ["a"] }] } });
        execute({ type: "adoptDirectorProposal", proposalId: "p" });
        if (locked)
            execute({ type: "setCharacterVoice", profile: { entityId: "a", voiceName: locked, stylePrompt: "natural", audioOwnership: "external_dry_dialogue" } });
        const before = repo.snapshot(), posts: string[] = [], auth = vi.spyOn(rt, "authorizeRequest"), reserve = vi.spyOn(rt.ledger, "reserve");
        let message = "";
        try {
            await dispatchCloudCharacterVoice({ runtimeStore: rt, providerSettings: settings, stagingRoot, transport: async (_url, init) => { posts.push(String(init.body)); throw Error("QA_STOP_BEFORE_NETWORK"); } }, before, { shotId: "shot", beatId: "b" }, explicit ? { voice: explicit } : {});
        }
        catch (err) {
            message = String(err);
        }
        const matched = posts[0]?.match(/"(?:Kore|Aoede|Puck|Charon|Fenrir)"/)?.[0] ?? "";
        console.log("QA-voice-gate", JSON.stringify({ name, auth: auth.mock.calls.length, reserve: reserve.mock.calls.length, simulatedPosts: posts.length, selected: matched, error: message, realNetwork: globalNet.mock.calls.length }));
        expect.soft(auth).toHaveBeenCalledTimes(permit ? 1 : 0);
        expect.soft(reserve).toHaveBeenCalledTimes(permit ? 1 : 0);
        expect.soft(posts).toHaveLength(permit ? 1 : 0);
        if (permit)
            expect(matched).toBe(JSON.stringify(expected));
        else
            expect.soft(message).toMatch(/音色|声音|声线|voice/i);
        expect(globalNet).not.toHaveBeenCalled();
        expect(rt.listUnclaimedReceipts(before.project.id)).toEqual([]);
        expect(existsSync(stagingRoot)).toBe(false);
        expect(repo.snapshot()).toEqual(before);
    }
    finally {
        vi.restoreAllMocks();
        rt.close();
        repo.close();
        rmSync(root, { recursive: true, force: true });
    }
});
