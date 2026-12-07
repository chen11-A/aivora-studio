import { expect, it, vi } from "vitest";
import { ANTIGRAVITY_DIRECTOR_SOURCE } from "../../shared/director-web-handoff";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { AntigravityDirector } from "./antigravity-director";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ProjectStore } from "../storage/project-store";

it("imports the agent proposal without writing shots, rejects stale and cancelled tasks", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "aivora-agy-test-"));
  const projects = new ProjectStore(folder);
  try {
    const ws = projects.openDemoProject();
    const ids = { projectId: ws.project.id, episodeId: ws.episodes[0]!.id };
    const open = (): ProjectWorkspace => projects.openProject(ids.projectId);
    const reply = (ticket: string) => JSON.stringify({
      handoffId: ticket, assets: [], scenes: [{ title: "雨夜码头", shots: [
        { title: "渡口远景", scale: "远景", durationSec: 6, visualPrompt: "露天码头，雨从木板边缘落下" },
      ] }],
    });
    const execute = vi.fn(async (task: { ticket: string; prompt: string }) => reply(task.ticket));
    const agent = new AntigravityDirector(execute);
    const input = { ...ids, antigravity: { kind: "run" as const } };
    const result = await agent.run(input, open);
    expect(result.ok).toBe(true);
    expect(result.proposal?.providerSummary).toBe(ANTIGRAVITY_DIRECTOR_SOURCE);
    expect(result.proposal?.reviewReport).toBeDefined();
    expect(open().shots).toEqual(ws.shots);

    execute.mockImplementationOnce(async (task) => {
      projects.updateEpisode({ ...ids, scriptText: ws.episodes[0]!.scriptText + "\n渡船靠岸。" });
      return reply(task.ticket);
    });
    expect((await agent.run(input, open)).ok).toBe(false);

    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    execute.mockImplementationOnce(async (task) => { await pending; return reply(task.ticket); });
    const running = agent.run(input, open);
    expect((await agent.run(input, open)).ok).toBe(false);
    expect((await agent.run({ ...ids, antigravity: { kind: "cancel" } }, open)).ok).toBe(true);
    release();
    expect((await running).message).toContain("取消");
    expect(open().shots).toEqual(ws.shots);
  } finally {
    projects.closeAll();
    rmSync(folder, { recursive: true, force: true });
  }
});
