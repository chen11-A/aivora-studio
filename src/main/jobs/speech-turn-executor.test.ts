import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { setProjectBudgetCap } from "./budget-ledger";
import { executeSpeechTurns } from "./speech-turn-executor";

it("reserves all turns, sends each confirmed voice, and never resends a completed turn after restart", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-speech-turns-"));
  let projects = new ProjectStore(base);
  try {
    const ws = projects.createProject({ name: "逐句", aspectRatio: "16:9" });
    const turns = [
      {
        id: "one",
        speakerAssetId: "a",
        speaker: "林晚",
        text: "灯亮吗？",
        voiceId: "nova",
        emotionTag: "",
        isOffScreen: false,
      },
      {
        id: "two",
        speakerAssetId: "b",
        speaker: "沈砚",
        text: "灭了。",
        voiceId: "onyx",
        emotionTag: "",
        isOffScreen: true,
      },
    ];
    const requests: Array<{ input: string; voice: string }> = [];
    const fetcher: typeof fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(Buffer.alloc(256, 42));
    };
    const makeInput = () => ({
      projects,
      projectId: ws.project.id,
      shotId: ws.shots[0]!.id,
      approvalId: "approved",
      turns,
      protocol: "openai-tts" as const,
      baseUrl: "https://api.openai.com/v1",
      apiKey: "key",
      modelId: "tts-1",
      providerLabel: "mock",
      fetcher,
      assertCurrent: () => {},
    });
    projects.withProjectDb(ws.project.id, (db) => setProjectBudgetCap(db, ws.project.id, 3));
    await expect(executeSpeechTurns(makeInput())).rejects.toThrow();
    expect(requests).toHaveLength(0);
    projects.withProjectDb(ws.project.id, (db) => setProjectBudgetCap(db, ws.project.id, 10));
    expect(await executeSpeechTurns(makeInput())).toHaveLength(2);
    expect(requests.map(({ input, voice }) => ({ input, voice }))).toEqual([
      { input: "灯亮吗？", voice: "nova" },
      { input: "灭了。", voice: "onyx" },
    ]);
    projects.closeAll();
    projects = new ProjectStore(base);
    expect(await executeSpeechTurns(makeInput())).toHaveLength(2);
    expect(requests).toHaveLength(2);
    let failedCalls = 0;
    const failingFetch: typeof fetch = async () => {
      failedCalls++;
      if (failedCalls === 2) throw new Error("connection lost");
      return new Response(Buffer.alloc(256, 43));
    };
    const interrupted = { ...makeInput(), approvalId: "interrupted", fetcher: failingFetch };
    await expect(executeSpeechTurns(interrupted)).rejects.toThrow(/connection lost/);
    expect(failedCalls).toBe(2);
    await expect(executeSpeechTurns(interrupted)).rejects.toThrow(/禁止重发/);
    expect(failedCalls).toBe(2);
  } finally {
    projects.closeAll();
    rmSync(base, { recursive: true, force: true });
  }
});
