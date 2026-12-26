import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";
it.each(["success", "timeout", "interrupted", "assembled", "single-conflict", "single-stale", "new-turn", "legacy-prop"])("queues A/B/A and guards speech identities and recovery (%s)", async (mode) => {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-multi-speech-"));
  let projects = new ProjectStore(path.join(base, "ws"));
  const vault = createSecretVault({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "dpapi",
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  });
  const config = new GlobalConfigStore(path.join(base, "config"), vault);
  try {
    const provider = config.saveProvider({
      name: "mock",
      protocol: "openai-tts",
      baseUrl: "https://api.openai.com/v1",
      models: ["tts-1"],
      apiKey: "key",
      enabled: true,
    });
    const catalog = config.getProviderCredentials(provider.id, "catalog")!;
    expect(config.saveProviderModelsIfUnchanged(catalog, provider.models, ["nova", "onyx"])).toBe(true);
    config.updateRouting({
      script: null,
      image: null,
      video: null,
      tts: { source: "provider", sourceId: provider.id, modelId: "tts-1" },
    });
    const ws = projects.createProject({ name: "逐句测试", aspectRatio: "16:9" });
    const a = projects.createAsset({
      projectId: ws.project.id,
      kind: "character",
      name: "林晚",
      voiceId: "nova",
    });
    const b = projects.createAsset({
      projectId: ws.project.id,
      kind: "character",
      name: "沈砚",
      voiceId: "onyx",
    });
    const shotId = ws.shots[0]!.id;
    projects.updateShot({
      projectId: ws.project.id,
      shotId,
      dialogue: "灯亮吗？灭了。灯亮吗？",
      speaker: "林晚",
      speakerAssetId: a.id,
      speakerStatus: "confirmed",
      dialogueTurns: [
        { id: "t1", speaker: "林晚", speakerAssetId: a.id, text: "灯亮吗？" },
        { id: "t2", speaker: "沈砚", speakerAssetId: b.id, text: "灭了。" },
        { id: "t3", speaker: "林晚", speakerAssetId: a.id, text: "灯亮吗？" },
      ],
    });
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath).toBeTruthy();
    const fixture = path.join(base, "line.wav");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner",
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=0.3",
      "-c:a",
      "pcm_s16le",
      fixture,
    ]);
    const requests: Array<{ input: string; voice: string }> = [];
    const fetcher: typeof fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      if ((mode === "timeout" || mode === "interrupted") && requests.length === 2) throw new Error("timeout");
      return new Response(readFileSync(fixture));
    };
    const queue = new GenerationJobQueue(
      projects,
      config,
      new OAuthManager(config, async () => undefined),
      fetcher,
    );
    const projectId = ws.project.id;
    if (mode === "single-conflict" || mode === "single-stale" || mode === "new-turn" || mode === "legacy-prop") {
      const turn = { id: "solo", speaker: "沈砚", speakerAssetId: b.id, text: "灯亮吗？" };
      projects.updateShot({ projectId, shotId, dialogue: turn.text, dialogueTurns: [] });
      const original = queue.preparePlan({ projectId, shotId, kind: "speech" });
      expect(original.canRun).toBe(true);
      if (mode === "legacy-prop") {
        const prop = projects.createAsset({ projectId, kind: "prop", name: a.name });
        projects.withProjectDb(projectId, db => db.run(
          "UPDATE shots SET speaker_asset_id=? WHERE id=?", prop.id, shotId,
        ));
        expect(projects.updateShot({ projectId, shotId, title: "保留" }).speakerAssetId).toBe(prop.id);
        await expect(queue.confirmAndRun(original)).rejects.toThrow(/角色|说话人/);
      } else if (mode === "single-stale") {
        projects.withProjectDb(projectId, db => db.run(
          "UPDATE shots SET dialogue_turns_json=? WHERE id=?",
          JSON.stringify([{ ...turn, speaker: a.name, speakerAssetId: "deleted-id" }]), shotId,
        ));
      } else {
        projects.updateShot({ projectId, shotId, dialogueTurns: [turn] });
      }
      if (mode === "new-turn") {
        await expect(queue.confirmAndRun(original)).rejects.toThrow();
      } else {
        const changed = queue.preparePlan({ projectId, shotId, kind: "speech" });
        expect(changed.canRun, JSON.stringify(changed.lockedInput.speechTurns)).toBe(false);
        expect(changed.blockingReason).toMatch(/角色|说话人/);
      }
      expect(requests).toHaveLength(0);
      return;
    }
    const plan = queue.preparePlan({ projectId, shotId, kind: "speech" });
    expect(plan.blockingReason).toBeFalsy();
    expect(plan.lockedInput.speechTurns?.map((turn) => turn.voiceId)).toEqual(["nova", "onyx", "nova"]);
    expect(JSON.parse(plan.providerSnapshotJson).speechQuoteCents).toBe(6);
    const result = await queue.confirmAndRun(plan);
    const takes = projects.openProject(projectId).takes.filter((take) => take.kind === "speech");
    if (mode === "success" || mode === "assembled") {
      expect(result.ok, result.message).toBe(true);
      expect(requests.map((r) => r.voice)).toEqual(["nova", "onyx", "nova"]);
      expect(takes).toHaveLength(1);
      expect(takes[0]!.isSelected).toBe(false);
      expect(takes[0]!.durationSec).toBeCloseTo(0.9, 1);
      if (mode === "assembled") {
        // Simulate interruption after all three local CAS writes but before the final transaction.
        projects.withProjectDb(projectId, db => {
          db.run("DELETE FROM takes WHERE id=?", takes[0]!.id);
          db.run("UPDATE jobs SET status='running' WHERE id=?", result.job.id);
        });
        projects.closeAll();
        projects = new ProjectStore(path.join(base, "ws"));
        const fresh = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined), fetcher);
        expect(fresh.listJobs(projectId)[0]?.status).toBe("unknown");
        const replies = await Promise.all([1, 2].map(() => fresh.recoverUnknownJob({ projectId, jobId: result.job.id })));
        expect(replies.filter(r => r.ok)).toHaveLength(1);
        expect(projects.openProject(projectId).takes.filter(t => t.kind === "speech")).toHaveLength(1);
        expect(requests).toHaveLength(3);
      }
    } else {
      expect(result.job.status).toBe("unknown");
      expect(takes).toHaveLength(0);
      expect(requests).toHaveLength(2);
      if (mode === "interrupted") {
        // Recreate durable state at the instant after dispatch, before timeout handlers ran.
        projects.withProjectDb(projectId, db => {
          db.run("UPDATE jobs SET status='running' WHERE id=?", result.job.id);
          db.run("UPDATE speech_turn_jobs SET status=CASE WHEN turn_id='t2' THEN 'dispatched' ELSE 'reserved' END WHERE turn_id!='t1'");
          db.run("UPDATE budget_ledger SET status='reserved', reserved_cents=quoted_cents, settled_cents=NULL WHERE status IN ('released','unknown_hold')");
        });
      }
      projects.closeAll();
      projects = new ProjectStore(path.join(base, "ws"));
      const fresh = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined), fetcher);
      expect(fresh.listJobs(projectId)[0]?.status).toBe("unknown");
      expect((await fresh.recoverUnknownJob({ projectId, jobId: result.job.id })).job.status).toBe("unknown");
      expect(fresh.preparePlan({ projectId, shotId, kind: "speech" }).canRun).toBe(false);
      await expect(fresh.confirmAndRun(plan)).rejects.toThrow();
      expect(requests).toHaveLength(2);
      const rows = projects.withProjectDb(projectId, (db) => db.all(
        "SELECT t.status, l.status AS money FROM speech_turn_jobs t JOIN budget_ledger l ON l.id=t.ledger_id ORDER BY t.turn_id",
      ));
      expect(rows).toEqual([
        { status: "succeeded", money: "settled_estimated" },
        { status: "unknown", money: "unknown_hold" },
        { status: "released", money: "released" },
      ]);
    }
  } finally {
    projects.closeAll();
    config.close();
    rmSync(base, { recursive: true, force: true });
  }
});
