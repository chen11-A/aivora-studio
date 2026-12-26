import { guardAgent } from "./director-outbound";
import { setProjectBudgetCap } from "../jobs/budget-policy";
import { saveOutboundPolicy } from "../storage/outbound-rights";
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
    expect((await agent.run(input, open)).ok).toBe(false);
    const frozen = guardAgent(projects, open(), ids.episodeId);
    frozen();
    projects.withProjectDb(ids.projectId, db => setProjectBudgetCap(db, ids.projectId, 0, { hardFreeze: true }));
    expect(() => frozen("整集任务")).toThrow(/冻结/);
    projects.withProjectDb(ids.projectId, db => setProjectBudgetCap(db, ids.projectId, 0));
    const credits = (enabled: number) => projects.withProjectDb(ids.projectId, db =>
      db.run("UPDATE budget_policies SET credits_only=? WHERE project_id=?", enabled, ids.projectId));
    credits(1);
    expect(() => guardAgent(projects, open(), ids.episodeId)()).toThrow(/仅用赠金/);
    credits(0);
    const changed = guardAgent(projects, open(), ids.episodeId);
    changed();
    const rights = (expectedRevision: number, kinds: string[]) => projects.withProjectDb(ids.projectId, db =>
      saveOutboundPolicy(db, { projectId: ids.projectId, expectedRevision, change: { kinds } }));
    rights(0, []);
    expect((await agent.run(input, open, guardAgent(projects, open(), ids.episodeId))).ok).toBe(false);
    rights(1, ["text"]);
    expect(() => changed("整集任务")).toThrow();
    expect(execute).not.toHaveBeenCalled();
    const result = await agent.run(input, open, guardAgent(projects, open(), ids.episodeId));
    expect(result.ok).toBe(true);
    expect(result.proposal?.providerSummary).toBe(ANTIGRAVITY_DIRECTOR_SOURCE);
    expect(result.proposal?.reviewReport).toBeDefined();
    expect(open().shots).toEqual(ws.shots);

    execute.mockImplementationOnce(async (task) => {
      projects.updateEpisode({ ...ids, scriptText: ws.episodes[0]!.scriptText + "\n渡船靠岸。" });
      return reply(task.ticket);
    });
    expect((await agent.run(input, open, guardAgent(projects, open(), ids.episodeId))).ok).toBe(false);

    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    execute.mockImplementationOnce(async (task) => { await pending; return reply(task.ticket); });
    const running = agent.run(input, open, guardAgent(projects, open(), ids.episodeId));
    expect((await agent.run(input, open, guardAgent(projects, open(), ids.episodeId))).ok).toBe(false);
    expect((await agent.run({ ...ids, antigravity: { kind: "cancel" } }, open)).ok).toBe(true);
    release();
    expect((await running).message).toContain("取消");
    expect(open().shots).toEqual(ws.shots);
  } finally {
    projects.closeAll();
    rmSync(folder, { recursive: true, force: true });
  }
});
