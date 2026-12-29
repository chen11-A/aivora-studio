import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { setProjectBudgetCap } from "./budget-ledger";
import {
  classifyShotFinOpsTier,
  estimateEpisodeFinOpsSandbox,
} from "./budget-finops-sandbox";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("S/A/B Funnel FinOps Budget Sandbox", () => {
  it("classifies shots by videoPlanMode, keyBeat, and dialogue density and computes low/mid/high bands + overBudget + hardFreeze", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-finops-sandbox-"));
    tempDirs.push(base);
    const store = new ProjectStore(path.join(base, "ws"));
    const ws = store.createProject({ name: "漏斗沙盘测试", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;
    const sceneId = ws.scenes[0]!.id;

    // Shot 1 (S tier via keyBeat=true)
    const shS1 = ws.shots[0]!;
    store.updateShot({
      projectId,
      shotId: shS1.id,
      durationSec: 5,
      keyBeat: true,
      videoPlanMode: "paid_video",
      dialogue: "短句",
    });

    // Shot 2 (S tier via high dialogue density)
    const shS2 = store.createShot({ projectId, episodeId, sceneId });
    store.updateShot({
      projectId,
      shotId: shS2.id,
      durationSec: 4,
      keyBeat: false,
      videoPlanMode: "paid_video",
      dialogue: "这是一段台词密度非常高的关键对白戏份，必须保证口型与微表情清晰连贯！",
    });

    // Shot 3 (A tier: regular paid_video, no keyBeat, sparse dialogue)
    const shA = store.createShot({ projectId, episodeId, sceneId });
    store.updateShot({
      projectId,
      shotId: shA.id,
      durationSec: 3,
      keyBeat: false,
      videoPlanMode: "paid_video",
      dialogue: "",
    });

    // Shot 4 (B tier: still_motion)
    const shB1 = store.createShot({ projectId, episodeId, sceneId });
    store.updateShot({
      projectId,
      shotId: shB1.id,
      durationSec: 4,
      keyBeat: true,
      videoPlanMode: "still_motion",
    });

    // Shot 5 (B tier: skip)
    const shB2 = store.createShot({ projectId, episodeId, sceneId });
    store.updateShot({
      projectId,
      shotId: shB2.id,
      durationSec: 3,
      videoPlanMode: "skip",
    });

    expect(
      classifyShotFinOpsTier({ videoPlanMode: "still_motion", keyBeat: true, dialogue: "long".repeat(20), durationSec: 3 }),
    ).toBe("B");
    expect(
      classifyShotFinOpsTier({ videoPlanMode: "paid_video", keyBeat: false, dialogue: "", durationSec: 3 }),
    ).toBe("A");
    expect(
      classifyShotFinOpsTier({ videoPlanMode: "paid_video", keyBeat: true, dialogue: "", durationSec: 3 }),
    ).toBe("S");

    store.withProjectDb(projectId, (db) => {
      // 1. Unlimited (max=0, hardFreeze=false)
      setProjectBudgetCap(db, projectId, 0, { hardFreeze: false });
      const unlimited = estimateEpisodeFinOpsSandbox(db, projectId, episodeId);
      expect(unlimited.totalShots).toBe(5);
      expect(unlimited.tiers.find((t) => t.tier === "S")?.count).toBe(2);
      expect(unlimited.tiers.find((t) => t.tier === "A")?.count).toBe(1);
      expect(unlimited.tiers.find((t) => t.tier === "B")?.count).toBe(2);
      expect(unlimited.estimatedLowCents).toBeLessThan(unlimited.estimatedMidCents);
      expect(unlimited.estimatedMidCents).toBeLessThan(unlimited.estimatedHighCents);
      const sumTierMid = unlimited.tiers.reduce((acc, t) => acc + t.estimatedCents, 0);
      expect(sumTierMid).toBe(unlimited.estimatedMidCents);
      expect(unlimited.hardFreeze).toBe(false);
      expect(unlimited.remainingCents).toBeNull();
      expect(unlimited.overBudget).toBe(false);

      // 2. Tight cap -> overBudget=true
      setProjectBudgetCap(db, projectId, Math.max(1, unlimited.estimatedMidCents - 10), { hardFreeze: false });
      const overCap = estimateEpisodeFinOpsSandbox(db, projectId, episodeId);
      expect(overCap.overBudget).toBe(true);
      expect(overCap.hardFreeze).toBe(false);

      // 3. Generous cap -> overBudget=false
      setProjectBudgetCap(db, projectId, unlimited.estimatedHighCents + 100, { hardFreeze: false });
      const underCap = estimateEpisodeFinOpsSandbox(db, projectId, episodeId);
      expect(underCap.overBudget).toBe(false);

      // 4. hardFreeze=true -> hardFreeze=true & overBudget=true even with generous cap
      setProjectBudgetCap(db, projectId, unlimited.estimatedHighCents + 100, { hardFreeze: true });
      const frozen = estimateEpisodeFinOpsSandbox(db, projectId, episodeId);
      expect(frozen.hardFreeze).toBe(true);
      expect(frozen.overBudget).toBe(true);
    });

    store.closeAll();
  });
});
