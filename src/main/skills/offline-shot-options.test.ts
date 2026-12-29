import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { speechTurnBlockingReason } from "../jobs/speech-turn-guard";
import { prepareSpeechTurns } from "../jobs/speech-turn-plan";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { applyDirectorProposalToDb } from "./director-apply";
import { buildOfflineDirectorProposal } from "./director-prompt";
import { saveDirectorProposalBaseline } from "./director-proposal-baseline";
import { DirectorService } from "./director-service";
import type { ProposedShotWithTurns } from "./offline-shot-options";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";
import { reviewProposalAgainstScript } from "./script-reviewer";

const platform = [
  "第一场 · 月台",
  "人物：林晚、沈砚",
  "林晚：你来了。",
  "沈砚：刚到。",
  "林晚：车晚点了？",
  "沈砚：十分钟。",
  "林晚：外面冷。",
  "沈砚：进来坐。",
  "林晚：我在等车。",
].join("\n");

const lines = [
  ["林晚", "你来了。"],
  ["沈砚", "刚到。"],
  ["林晚", "车晚点了？"],
  ["沈砚", "十分钟。"],
  ["林晚", "外面冷。"],
  ["沈砚", "进来坐。"],
  ["林晚", "我在等车。"],
];

it("proposes compact dialogue candidates while keeping source turns, speakers and warnings", () => {
  const conservative = buildOfflineDirectorProposal("空站台", platform, { offlineOption: "conservative" });
  const compact = buildOfflineDirectorProposal("空站台", platform, { offlineOption: "compact" });
  const a = conservative.scenes.flatMap((s) => s.shots);
  const b = compact.scenes.flatMap((s) => s.shots) as ProposedShotWithTurns[];
  expect(a.length).toBe(7);
  expect(b.length).toBeLessThan(a.length);
  const turns = b.flatMap((s) =>
    s.dialogueTurns?.length ? s.dialogueTurns.map((t) => [t.speaker, t.text]) : [[s.speaker, s.dialogue]],
  );
  expect(turns).toEqual(lines);
  expect(b.every((s) => s.sourceSpan && s.sourceExcerpt)).toBe(true);
  for (const shot of b) {
    expect(
      speechTurnBlockingReason(
        { ...shot, sourceSpan: shot.sourceSpan ?? null },
        platform,
        ["林晚", "沈砚"],
        false,
        true,
      ),
    ).toBeNull();
  }
  const paired = b.find((s) => (s.dialogueTurns?.length ?? 0) > 1)!;
  const wrong = {
    ...paired,
    sourceSpan: paired.sourceSpan ?? null,
    dialogueTurns: paired.dialogueTurns!.map((t, i) =>
      i === 1 ? { ...t, speaker: t.speaker === "林晚" ? "沈砚" : "林晚" } : t),
  };
  expect(wrong.dialogueTurns[1]!.speaker).not.toBe(paired.dialogueTurns![1]!.speaker);
  expect(speechTurnBlockingReason(wrong, platform, ["林晚", "沈砚"], false, true)).toMatch(/说话人/);
  const changed = {
    ...compact,
    scenes: compact.scenes.map((scene) => ({
      ...scene,
      shots: scene.shots.map((shot) =>
        shot === paired ? { ...shot, dialogueTurns: wrong.dialogueTurns } : shot,
      ),
    })),
  };
  expect(
    reviewProposalAgainstScript({
      proposal: changed,
      scriptText: platform,
      existingAssets: [],
      episodeTitle: "空站台",
    }).issues.some((issue) => issue.category === "wrong_speaker" && issue.severity === "error"),
  ).toBe(true);
  expect(compact.providerSummary).toMatch(/本地|规则/);
});

it("applies and reopens the compact proposal with all source turns and speakers intact", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-compact-"));
  const store = new ProjectStore(dir);
  try {
    const ws = store.createProject({ name: "空站台", aspectRatio: "16:9", initialScript: platform });
    const ep = ws.episodes[0]!;
    const proposal = stampDirectorProposalSnapshot(
      ws,
      ep.id,
      buildOfflineDirectorProposal(ep.title, platform, { offlineOption: "compact" }),
    );
    saveDirectorProposalBaseline(store, ws, proposal);
    const result = applyDirectorProposalToDb(store, { projectId: ws.project.id, episodeId: ep.id, proposal });
    expect(result.ok, result.message).toBe(true);
    store.closeAll();
    const restored = store.openProject(ws.project.id);
    const shots = restored.shots
      .filter((s) => s.episodeId === ep.id)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(shots).toHaveLength(4);
    expect(
      shots.flatMap((s) =>
        s.dialogueTurns?.length ? s.dialogueTurns.map((t) => [t.speaker, t.text]) : [[s.speaker, s.dialogue]],
      ),
    ).toEqual(lines);
    for (const shot of shots) {
      expect(speechTurnBlockingReason(shot, platform, ["林晚", "沈砚"], false, true)).toBeNull();
    }
    const voices = restored.assets.map((asset) =>
      asset.name === "林晚"
        ? { ...asset, voiceId: "voice-lin" }
        : asset.name === "沈砚"
          ? { ...asset, voiceId: "voice-shen" }
          : asset,
    );
    for (const shot of shots.filter((s) => (s.dialogueTurns?.length ?? 0) > 1)) {
      const prepared = prepareSpeechTurns(shot, voices);
      expect(prepared.map((turn) => [turn.speaker, turn.voiceId])).toEqual(
        shot.dialogueTurns!.map((turn) => [turn.speaker, turn.speaker === "林晚" ? "voice-lin" : "voice-shen"]),
      );
    }
  } finally {
    store.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("exposes the option through the actual offline director service without a provider call", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-compact-service-"));
  const store = new ProjectStore(path.join(dir, "projects"));
  const vault = createSecretVault({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "dpapi",
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  });
  const config = new GlobalConfigStore(path.join(dir, "config"), vault);
  try {
    const ws = store.createProject({ name: "空站台", aspectRatio: "16:9", initialScript: platform });
    const service = new DirectorService(store, config, new OAuthManager(config, async () => undefined));
    const result = await service.proposeSplit({
      projectId: ws.project.id,
      episodeId: ws.episodes[0]!.id,
      mode: "offline",
      offlineOption: "compact",
    } as Parameters<DirectorService["proposeSplit"]>[0]);
    expect(result.ok, result.message).toBe(true);
    expect(result.proposal?.scenes.flatMap((scene) => scene.shots)).toHaveLength(4);
    expect(result.message).toContain("非 AI");
  } finally {
    store.closeAll();
    config.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps uncertain speaker turns separate and permits deliberately repeated lines", () => {
  const ambiguous = "第一场 · 月台\n未知：你来了。\n有人：你在等我？\n未知：我在等车。";
  const proposal = buildOfflineDirectorProposal("待确认", ambiguous, { offlineOption: "compact" });
  expect(
    proposal.scenes
      .flatMap((s) => s.shots)
      .every((s) => ((s as ProposedShotWithTurns).dialogueTurns?.length ?? 0) <= 1),
  ).toBe(true);
  const repeat = platform.replace("林晚：我在等车。", "林晚：你来了。");
  const shots = buildOfflineDirectorProposal("重复对白", repeat, { offlineOption: "compact" }).scenes.flatMap(
    (s) => s.shots,
  ) as ProposedShotWithTurns[];
  expect(
    shots
      .flatMap((s) => (s.dialogueTurns?.length ? s.dialogueTurns.map((t) => t.text) : [s.dialogue]))
      .filter((x) => x === "你来了。"),
  ).toHaveLength(2);
});
