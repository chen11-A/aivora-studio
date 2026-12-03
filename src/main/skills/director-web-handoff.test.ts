import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WEB_DIRECTOR_SOURCE } from "../../shared/director-web-handoff";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { DirectorService } from "./director-service";

const tempDirs: string[] = [];
const openProjects: ProjectStore[] = [];
const openConfigs: GlobalConfigStore[] = [];

afterEach(() => {
  while (openProjects.length > 0) {
    try {
      openProjects.pop()!.closeAll();
    } catch {
      // ignore double close
    }
  }
  while (openConfigs.length > 0) {
    try {
      openConfigs.pop()!.close();
    } catch {
      // ignore double close
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setup() {
  const folder = mkdtempSync(path.join(tmpdir(), "aivora-gemini-web-"));
  tempDirs.push(folder);
  const projects = new ProjectStore(path.join(folder, "projects"));
  const config = new GlobalConfigStore(path.join(folder, "app"), createSecretVault({
    isEncryptionAvailable: () => false,
    getSelectedStorageBackend: () => "basic_text",
    encryptString: () => { throw new Error("unexpected vault call"); },
    decryptString: () => { throw new Error("unexpected vault call"); },
  }));
  openProjects.push(projects);
  openConfigs.push(config);
  const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error("unexpected network call"));
  const service = new DirectorService(projects, config, new OAuthManager(config, async () => {}), fetcher);
  const workspace = projects.openDemoProject();
  const ids = { projectId: workspace.project.id, episodeId: workspace.episodes[0]!.id };
  const prepare = () => service.proposeSplit({ ...ids, webHandoff: { kind: "prepare" } });
  const receive = (ticket: string, reply: string, episodeId = ids.episodeId) =>
    service.proposeSplit({ ...ids, episodeId, webHandoff: { kind: "import", ticket, reply } });
  const snapshot = () => projects.openProject(ids.projectId);
  const result = (handoffId: string) => JSON.stringify({
    handoffId,
    targetProjectId: "untrusted",
    targetScriptSha256: "untrusted",
    providerSummary: "fake execution receipt",
    scenes: [{ title: "雨夜码头", existingSceneId: "untrusted-scene", shots: [{
      title: "渡口远景", existingShotId: "untrusted-shot", scale: "远景", durationSec: 6, visualPrompt: "露天码头，雨从木板边缘落下",
      continuityIn: { locationZoneLabel: "露天码头", sceneAssetId: "untrusted-scene-asset", excludedZoneLabels: ["雨棚"] },
    }] }],
  });
  return { projects, service, ids, workspace, prepare, receive, snapshot, result, fetcher };
}

it("previews a pasted external result without API access, auto-adopting or trusting supplied provenance", async () => {
  const s = setup();
  const { webHandoff: handoff } = await s.prepare();
  expect(handoff?.prompt).toContain(s.workspace.episodes[0]!.scriptText.trim());
  expect(handoff?.prompt).toContain(handoff?.ticket);
  const wrappedReply = "好的，以下是按要求整理的拆镜 JSON：\n```json\n" + s.result(handoff!.ticket) + "\n```\n如需微调可继续告诉我。";
  const imported = await s.receive(handoff!.ticket, wrappedReply);
  expect(imported.ok).toBe(true);
  expect(imported.proposal).toMatchObject({
    providerSummary: WEB_DIRECTOR_SOURCE,
    targetProjectId: s.ids.projectId,
    targetEpisodeId: s.ids.episodeId,
  });
  expect(imported.proposal?.targetScriptSha256).not.toBe("untrusted");
  expect(imported.proposal?.reviewReport).toBeDefined();
  expect(imported.proposal?.scenes[0]?.shots[0]?.continuityIn?.locationZoneLabel).toBe("露天码头");
  expect(imported.proposal?.scenes[0]?.shots[0]?.continuityIn?.sceneAssetId).toBeUndefined();
  expect(JSON.stringify(imported.proposal)).not.toContain("untrusted");
  expect(s.snapshot().shots).toEqual(s.workspace.shots);
  expect(s.fetcher).not.toHaveBeenCalled();
  expect((await s.receive(handoff!.ticket, s.result(handoff!.ticket))).ok).toBe(false);
});

it("rejects malformed, unrelated, switched-episode and stale results without changing shots", async () => {
  const s = setup();
  const { webHandoff: handoff } = await s.prepare();
  const ticket = handoff!.ticket;
  expect((await s.receive(ticket, "not JSON")).message).toContain("格式");
  expect((await s.receive(ticket, s.result("different"))).message).toContain("编号不匹配");
  expect((await s.receive(ticket, s.result(ticket), "different-episode")).ok).toBe(false);
  s.projects.updateEpisode({ ...s.ids, scriptText: s.workspace.episodes[0]!.scriptText + "\n沈叔接过钥匙。" });
  expect((await s.receive(ticket, s.result(ticket))).message).toContain("已修改");
  expect(s.snapshot().shots).toEqual(s.workspace.shots);
  expect(s.fetcher).not.toHaveBeenCalled();
});

it("keeps the normal stale-apply guard after import", async () => {
  const s = setup();
  const { webHandoff: handoff } = await s.prepare();
  const imported = await s.receive(handoff!.ticket, s.result(handoff!.ticket));
  expect(imported.ok).toBe(true);
  s.projects.updateEpisode({ ...s.ids, scriptText: s.workspace.episodes[0]!.scriptText + "\n渡船靠岸。" });
  const applied = s.service.applyProposal({ ...s.ids, proposal: imported.proposal! });
  expect(applied.ok).toBe(false);
  expect(s.snapshot().shots).toEqual(s.workspace.shots);
});
