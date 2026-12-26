import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { listeningIssue, type EpisodeReviewInput } from "../../shared/dialogue-listening";
import { ProjectStore } from "../storage/project-store";
import { registerDeliveryIpcHandlers } from "./register-delivery-ipc";

const { handlers, record } = vi.hoisted(() => ({
  handlers: new Map<string, (input: EpisodeReviewInput) => Promise<{ok:boolean; message:string}>>(),
  record: vi.fn(),
}));
vi.mock("./ipc-helpers", () => ({ createAuthorizedIpcRegistrar: () => handlers.set.bind(handlers) }));
vi.mock("../media/delivery-journal", async importOriginal => ({
  ...await importOriginal<typeof import("../media/delivery-journal")>(),
  recordEpisodeReviewSignOff: record,
}));

it("rejects missing, repeated and stale listening confirmations at the delivery handler", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "listen-"));
  const projects = new ProjectStore(dir);
  try {
    registerDeliveryIpcHandlers({projects, allowedRevealPaths: new Set(), assertAuthorized: () => undefined});
    const sign = handlers.get(IPC_CHANNELS.DELIVERY_SIGN_OFF_EPISODE)!;
    const ws = projects.createProject({name:"试听",aspectRatio:"16:9"});
    const projectId = ws.project.id, episodeId = ws.episodes[0]!.id;
    const shotId = ws.shots[0]!.id;
    projects.updateShot({projectId,shotId,dialogue:"有人吗？",speaker:"林晚",speakerStatus:"confirmed"});
    const current = projects.openProject(projectId);
    const digest = computeEpisodeExportSnapshotDigest(current, episodeId);
    const input = {projectId,episodeId,expectedSnapshotDigest:digest,heardShotIds:[shotId]};
    expect(listeningIssue(current,input,digest)).toBeNull();
    for (const heardShotIds of [[],[shotId,shotId],["other"]]) {
      expect(await sign({...input,heardShotIds})).toMatchObject({ok:false,message:expect.stringContaining("逐镜试听")});
    }
    projects.updateShot({projectId,shotId,dialogueTurns:[{id:"turn",speaker:"陈伯",text:"有人吗？"}]});
    expect(await sign(input)).toMatchObject({ok:false,message:expect.stringContaining("版本已变化")});
    expect(record).not.toHaveBeenCalled();
  } finally { projects.closeAll(); rmSync(dir,{recursive:true,force:true}); }
});
