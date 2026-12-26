import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { recordEpisodeReviewSignOff } from "../media/delivery-journal";
import { saveOutboundPolicy } from "../storage/outbound-rights";
import { ProjectStore } from "../storage/project-store";
import { LocalMcpServer } from "./local-mcp-server";

it.each(["pending", "applied", "revoked"])("rechecks soundscape changes at %s", async phase => {
  const root = mkdtempSync(path.join(tmpdir(), "mcp-approval-"));
  const projects = new ProjectStore(root);
  const server = new LocalMcpServer(projects);
  try {
    const ws = projects.createProject({ name: "授权检查", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;
    const session = await server.start(0, projectId);
    const propose = async () => {
      const response = await fetch(session.endpointUrl!, {
        method: "POST",
        headers: { Authorization: "Bearer " + session.token, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
          name: "update_episode_soundscape",
          arguments: { projectId, episodeId, ambiencePreset: "rain_night", ambienceVolumeDb: -20 },
        } }),
      });
      return await response.json() as { error?: unknown };
    };
    expect((await propose()).error).toBeUndefined();
    const id = server.getStatus().changes[0]!.id;
    if (phase === "applied") server.applyChange(projectId, id);
    const current = projects.openProject(projectId);
    if (phase === "revoked") {
      projects.withProjectDb(projectId, db => {
        saveOutboundPolicy(db, { projectId, expectedRevision: 0, change: { kinds: [] } });
        saveOutboundPolicy(db, { projectId, expectedRevision: 1, change: { kinds: ["text"] } });
      });
      expect(() => server.applyChange(projectId, id)).toThrow(/外发范围/);
      server.rejectChange(projectId, id);
    } else {
      const digest = computeEpisodeExportSnapshotDigest(current, episodeId);
      projects.withProjectDb(projectId, db => recordEpisodeReviewSignOff(db, episodeId, digest));
      if (phase === "pending") expect(() => server.applyChange(projectId, id)).toThrow(/冻结/);
      else expect(() => server.undoChange(projectId, id)).toThrow(/冻结/);
    }
    expect((await propose()).error).toBeDefined();
    expect(projects.openProject(projectId).episodes[0]!.ambiencePreset).toBe(current.episodes[0]!.ambiencePreset);
    const log = projects.withProjectDb(projectId, db => db.all<{action:string}>(
      "SELECT action FROM mcp_change_audit WHERE change_id=? ORDER BY rowid", id));
    expect(log.map(r => r.action)).toEqual(phase === "pending" ? ["proposed"] :
      ["proposed", phase === "applied" ? "applied" : "rejected"]);
  } finally {
    await server.stop();
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
