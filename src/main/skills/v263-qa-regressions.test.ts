import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateEpisodeNominalDurationSec } from "../../shared/media-selection";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { V22_IPC_CHANNELS } from "../../shared/types/v22-workbench";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { buildGridKeyframePrompt, selectSameSceneGridTargets } from "../providers/creative-presets";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { buildOfflineDirectorProposal } from "./director-prompt";
import { DirectorService } from "./director-service";
import { buildScreenwriterOutline } from "./screenwriter-outline";

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: {
    removeHandler: (ch: string) => {
      ipcHandlers.delete(ch);
    },
    handle: (ch: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(ch, fn);
    },
  },
  dialog: {},
}));

const tempDirs: string[] = [];
const closers: Array<() => void> = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

afterEach(() => {
  ipcHandlers.clear();
  while (closers.length > 0) closers.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createTempStore() {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-v263-"));
  tempDirs.push(base);
  const projects = new ProjectStore(path.join(base, "projects"));
  const globalConfig = new GlobalConfigStore(path.join(base, "global"), mockVault);
  closers.push(() => {
    projects.closeAll();
    globalConfig.close();
  });
  const oauth = new OAuthManager(globalConfig, async () => undefined);
  const director = new DirectorService(projects, globalConfig, oauth);
  return { base, projects, director };
}

describe("v2.6.3 QA regressions (#10, #11, #12, #13, #17, #18)", () => {
  it("#10: previewTimelineSnapshotKey ignores volatile updatedAt/createdAt while detecting semantic edits", () => {
    const { projects } = createTempStore();
    const ws = projects.createProject({ name: "快照稳定性测试", aspectRatio: "16:9", stylePreset: "国风" });
    const epId = ws.episodes[0]!.id;
    const baseKey = previewTimelineSnapshotKey(ws, epId);

    const withNewTimestamps: ProjectWorkspace = structuredClone(ws);
    withNewTimestamps.project.updatedAt = "2099-01-01T00:00:00.000Z";
    withNewTimestamps.project.createdAt = "2099-01-01T00:00:00.000Z";
    withNewTimestamps.episodes[0]!.updatedAt = "2099-01-01T00:00:00.000Z";
    withNewTimestamps.shots[0]!.updatedAt = "2099-01-01T00:00:00.000Z";
    if (withNewTimestamps.takes[0]) withNewTimestamps.takes[0].createdAt = "2099-01-01T00:00:00.000Z";
    if (withNewTimestamps.assets[0]) withNewTimestamps.assets[0].updatedAt = "2099-01-01T00:00:00.000Z";

    expect(previewTimelineSnapshotKey(withNewTimestamps, epId)).toBe(baseKey);

    const withSemanticTrim: ProjectWorkspace = structuredClone(withNewTimestamps);
    withSemanticTrim.shots[0]!.trimOutSec = 3.0;
    expect(previewTimelineSnapshotKey(withSemanticTrim, epId)).not.toBe(baseKey);
  });

  it("#11: prepending a paragraph in plain script preserves takes & hand-edited subtitles without cross-wiring", async () => {
    const { projects, director } = createTempStore();
    const ws = projects.createProject({ name: "增量拆镜防串位", aspectRatio: "16:9", stylePreset: "国风" });
    const epId = ws.episodes[0]!.id;

    const scriptV1 = [
      "林晚推开晚照书店木门：“雨太大了。”",
      "沈砚放下青瓷杯：“坐下喝口热茶。”",
    ].join("\n\n");
    projects.updateEpisode({ projectId: ws.project.id, episodeId: epId, scriptText: scriptV1 });

    const prop1 = await director.proposeSplit({ projectId: ws.project.id, episodeId: epId });
    expect(prop1.ok && prop1.proposal).toBeTruthy();
    const applied1 = director.applyProposal({
      projectId: ws.project.id,
      episodeId: epId,
      proposal: prop1.proposal!,
    });
    expect(applied1.ok).toBe(true);

    const shotsBefore = applied1.workspace!.shots
      .filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(shotsBefore.length).toBeGreaterThanOrEqual(2);
    const shotA = shotsBefore.find((s) => s.dialogue.includes("雨太大了"))!;
    const shotB = shotsBefore.find((s) => s.dialogue.includes("喝口热茶"))!;
    expect(shotA).toBeTruthy();
    expect(shotB).toBeTruthy();

    const wsWithTakeA = projects.addSyntheticTake({
      projectId: ws.project.id,
      shotId: shotA.id,
      kind: "video",
      label: "TAKE_A",
    });
    const takeAId = wsWithTakeA.shots.find((s) => s.id === shotA.id)!.selectedVideoTakeId!;
    const wsWithTakeB = projects.addSyntheticTake({
      projectId: ws.project.id,
      shotId: shotB.id,
      kind: "video",
      label: "TAKE_B",
    });
    const takeBId = wsWithTakeB.shots.find((s) => s.id === shotB.id)!.selectedVideoTakeId!;
    projects.updateShot({ projectId: ws.project.id, shotId: shotA.id, subtitle: "手工字幕A" });
    projects.updateShot({ projectId: ws.project.id, shotId: shotB.id, subtitle: "手工字幕B" });

    // Prepend a brand-new paragraph above, shifting paragraph indices 0->1 and 1->2
    const scriptV2 = [
      "暴雨砸在老街青石板上，屋檐滴水成帘。",
      "林晚推开晚照书店木门：“雨太大了。”",
      "沈砚放下青瓷杯：“坐下喝口热茶。”",
    ].join("\n\n");
    projects.updateEpisode({ projectId: ws.project.id, episodeId: epId, scriptText: scriptV2 });

    const prop2 = await director.proposeSplit({ projectId: ws.project.id, episodeId: epId });
    expect(prop2.ok && prop2.proposal).toBeTruthy();
    const applied2 = director.applyProposal({
      projectId: ws.project.id,
      episodeId: epId,
      proposal: prop2.proposal!,
    });
    expect(applied2.ok).toBe(true);

    const shotsAfter = applied2.workspace!.shots
      .filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(shotsAfter.length).toBe(3);

    const newTop = shotsAfter[0]!;
    const afterA = shotsAfter.find((s) => s.dialogue.includes("雨太大了"))!;
    const afterB = shotsAfter.find((s) => s.dialogue.includes("喝口热茶"))!;

    // New Shot 1 MUST NOT steal Shot A's video take or subtitle
    expect(newTop.id).not.toBe(shotA.id);
    expect(newTop.selectedVideoTakeId).toBeNull();
    // Shot A & Shot B keep their exact IDs, video takes, and hand-edited subtitles
    expect(afterA.id).toBe(shotA.id);
    expect(afterA.selectedVideoTakeId).toBe(takeAId);
    expect(afterA.subtitle).toBe("手工字幕A");
    expect(afterB.id).toBe(shotB.id);
    expect(afterB.selectedVideoTakeId).toBe(takeBId);
    expect(afterB.subtitle).toBe("手工字幕B");
  });

  it("#12: recognizes 第1集/第2集 and 第 1 集 headings as episode boundaries and never creates heading shots", () => {
    const rawText = [
      "第1集 雨夜晚照书店",
      "林晚推开木门，雨水顺着伞尖滴落。",
      "第 2 集 · 临江茶楼摊牌",
      "沈砚放下青瓷杯：“你终于来了。”",
    ].join("\n\n");

    const outline = buildScreenwriterOutline({ rawText, defaultTitle: "测试剧" });
    expect(outline.episodes).toHaveLength(2);
    expect(outline.episodes[0]!.title).toBe("第 1 集 · 雨夜晚照书店");
    expect(outline.episodes[1]!.title).toBe("第 2 集 · 临江茶楼摊牌");

    const proposal = buildOfflineDirectorProposal("测试剧", rawText);
    const allShots = proposal.scenes.flatMap((sc) => sc.shots);
    expect(allShots.length).toBeGreaterThanOrEqual(2);
    for (const sh of allShots) {
      expect(sh.title).not.toMatch(/第\s*[12一二]\s*集/);
      expect(sh.visualPrompt).not.toMatch(/^第\s*[12一二]\s*集/);
    }
  });

  it("#13: estimateEpisodeNominalDurationSec subtracts clamped dissolve overlaps", () => {
    const { projects } = createTempStore();
    const ws = projects.createProject({ name: "叠化时长测试", aspectRatio: "16:9", stylePreset: "国风" });
    const template = ws.shots[0]!;
    const makeShot = (overrides: Partial<Shot>): Shot => ({
      ...structuredClone(template),
      playbackRate: 1,
      freezeTailSec: 0,
      seamTransitionType: "cut",
      seamTransitionSec: 0.4,
      ...overrides,
    });
    const shots = [
      makeShot({ id: "s1", orderIndex: 0, durationSec: 4.5, trimInSec: 0, trimOutSec: 4.5, seamTransitionType: "dissolve", seamTransitionSec: 0.6 }),
      makeShot({ id: "s2", orderIndex: 1, durationSec: 5.0, trimInSec: 0, trimOutSec: 5.0, seamTransitionType: "dip_to_black", seamTransitionSec: 0.6 }),
      makeShot({ id: "s3", orderIndex: 2, durationSec: 4.63, trimInSec: 0, trimOutSec: 4.63 }),
    ];
    // 4.5 + 5.0 + 4.63 = 14.13; dissolve overlap 0.6 -> 13.53; dip_to_black does not shorten duration
    expect(estimateEpisodeNominalDurationSec(shots)).toBe(13.53);
  });

  it("#17: SKILLS_SET_ACTIVE rejects non-existent skill IDs and accepts known built-in IDs", async () => {
    const { registerV22WorkbenchIpc } = await import("../ipc/register-v22-ipc");
    const { projects } = createTempStore();
    const ws = projects.createProject({ name: "模板校验测试", aspectRatio: "16:9", stylePreset: "国风" });
    registerV22WorkbenchIpc({ projects, getWindow: () => null, assertAuthorized: () => {} });

    const setActive = ipcHandlers.get(V22_IPC_CHANNELS.SKILLS_SET_ACTIVE);
    expect(setActive).toBeTypeOf("function");

    const badStoryboard = setActive!({}, {
      projectId: ws.project.id,
      storyboardSkillId: "nonexistent-skill-id-999",
    }) as { ok: boolean; message: string };
    expect(badStoryboard.ok).toBe(false);
    expect(badStoryboard.message).toContain("nonexistent-skill-id-999");

    const badScreenplay = setActive!({}, {
      projectId: ws.project.id,
      screenplaySkillId: "ghost-screenplay-id",
    }) as { ok: boolean; message: string };
    expect(badScreenplay.ok).toBe(false);
    expect(badScreenplay.message).toContain("ghost-screenplay-id");

    const validRes = setActive!({}, {
      projectId: ws.project.id,
      storyboardSkillId: "storyboard-default",
    }) as { ok: boolean; active?: { storyboardSkillId: string } };
    expect(validRes.ok).toBe(true);
    expect(validRes.active?.storyboardSkillId).toBe("storyboard-default");
  });

  it("#18: grid targets strip existing shot-number prefixes and prompt never produces double punctuation", () => {
    const { projects } = createTempStore();
    const ws = projects.createProject({ name: "宫格去重测试", aspectRatio: "16:9", stylePreset: "国风" });
    const epId = ws.episodes[0]!.id;
    const scId = ws.scenes[0]!.id;
    projects.updateShot({
      projectId: ws.project.id,
      shotId: ws.shots[0]!.id,
      title: "镜 03 · 茶楼灯影摇曳",
      visualPrompt: "暖光茶楼长镜头。",
    });
    const refreshed = projects.openProject(ws.project.id);
    const shots = refreshed.shots.filter((s) => s.episodeId === epId && s.sceneId === scId);
    const plan = selectSameSceneGridTargets({
      epShots: shots,
      startShotId: shots[0]!.id,
      layout: "2x2",
      mode: "multi_shot",
    });
    expect(plan.targetLabels[0]).toBe("镜 01 · 茶楼灯影摇曳");
    expect(plan.targetLabels[0]).not.toMatch(/镜\s*01\s*·\s*镜\s*03/);

    const built = buildGridKeyframePrompt({
      aspectRatio: "16:9",
      layout: "2x2",
      shotTitle: "茶楼 · 镜01",
      basePrompt: "画风：国风。暖光茶楼长镜头。",
      cellNotes: ["镜01 中景/固定 暖光茶楼长镜头。"],
    });
    expect(built.prompt).not.toContain("。。");
  });
});
