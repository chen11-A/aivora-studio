import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeScreenplayDraft, screenplayAdaptationSource } from "../../shared/screenplay-writing";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { ProjectStore } from "../storage/project-store";
import { runScreenplayDraft } from "./screenplay-draft-service";

const novel = "  新渡头的风铃坏了。\r\n阿宁在灯下认出一张泛黄的旧船票。票根缺了一角，和祖父留下的那片严丝合缝。\n";
const draftA = normalizeScreenplayDraft([
  "第一场 · 渡口 · 外景 · 夜",
  "阿宁翻过手中旧船票，摊开从口袋里取出的半张票根。",
  "她把两条撕痕对在一起。灯光下，两片纸拼成了一只完整的白鹭。",
].join("\n"), "", 30);
const draftB = draftA.replace("白鹭", "飞鸟");
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture(initialScript = novel) {
  const root = mkdtempSync(join(tmpdir(), "改编 原文-"));
  const store = new ProjectStore(root);
  const before = store.createProject({ name: "渡头", aspectRatio: "16:9", initialScript });
  const projectId = before.project.id;
  const episodeId = before.episodes[0]!.id;
  const ids = { projectId, episodeId };
  const adoption = { ...ids, expectedScriptText: initialScript, adoptAdaptation: { expectedSourceText: null }, scriptText: draftA };
  const preview = { ...ids, expectedScriptText: initialScript, expectedAdaptationSourceText: null,
    adaptEpisodeText: true, brief: "", targetSec: 30 };
  cleanups.push(() => { store.closeAll(); rmSync(root, { recursive: true, force: true }); });
  return { store, root, before, adoption, preview, ids, projectId, episodeId };
}

describe("小说原文与采用剧本分开保存", () => {
  it("keeps previews read-only and reuses the original after adoption, ordinary edits, restart and ZIP restore", async () => {
    const { store, root, before, adoption, preview, ids, projectId, episodeId } = fixture();
    const prompts: string[] = [];
    const run: Parameters<typeof runScreenplayDraft>[1] = async ({ userPrompt }) => {
      prompts.push(userPrompt);
      return { ok: true, rawText: prompts.length === 1 ? draftA : draftB, providerSummary: "测试" };
    };
    expect((await runScreenplayDraft(store, run, preview)).scriptText).toBe(draftA);
    expect(store.openProject(projectId).episodes[0]).toEqual(before.episodes[0]);
    expect(before.episodes[0]!.adaptationSourceText).toBeNull();
    expect(store.updateEpisode(adoption)).toMatchObject({ scriptText: draftA, adaptationSourceText: novel });
    const edited = draftA + "\n阿宁抬头望向对岸。";
    store.updateEpisode({ ...ids, scriptText: edited });
    store.closeAll();
    const reopened = store.openProject(projectId);
    expect(reopened.shots).toEqual(before.shots);
    expect(reopened.takes).toEqual(before.takes);
    expect(screenplayAdaptationSource(reopened.episodes[0]!)).toBe(novel);
    const next = { ...preview, expectedScriptText: edited, expectedAdaptationSourceText: novel };
    expect((await runScreenplayDraft(store, run, next)).scriptText).toBe(draftB);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toBe(prompts[0]);
    expect(prompts[1]).toContain("【本集原文（仅供改编）】\n" + novel);
    expect(prompts[1]).not.toContain("白鹭");
    const digest = computeEpisodeExportSnapshotDigest(reopened, episodeId);
    expect(digest).not.toBe(computeEpisodeExportSnapshotDigest(before, episodeId));
    expect(computeEpisodeExportSnapshotDigest({
      ...reopened, episodes: reopened.episodes.map((ep) => ({ ...ep, adaptationSourceText: null })),
    }, episodeId)).toBe(digest);
    store.updateEpisode({ ...ids, expectedScriptText: edited, scriptText: draftB, adoptAdaptation: { expectedSourceText: novel } });
    const zip = join(root, "可编辑 副本.zip");
    await store.exportArchiveToPath(projectId, zip);
    const restored = await store.importArchiveFromPath(zip);
    expect(restored.episodes[0]).toMatchObject({ scriptText: draftB, adaptationSourceText: novel });
  });

  it("rejects a stale source even if an intervening edit restored identical editable text", async () => {
    const { store, adoption, preview, ids, projectId } = fixture();
    const run = vi.fn(async () => {
      store.updateEpisode(adoption);
      store.updateEpisode({ ...ids, scriptText: novel });
      return { ok: true as const, rawText: draftB, providerSummary: "测试" };
    });
    try {
      expect((await runScreenplayDraft(store, run, preview)).ok).toBe(false);
      expect((await runScreenplayDraft(store, run, preview)).ok).toBe(false);
      expect(run).toHaveBeenCalledTimes(1);
      expect(() => store.updateEpisode(adoption)).toThrow("原文已经变化");
      expect(store.openProject(projectId).episodes[0]).toMatchObject({ scriptText: novel, adaptationSourceText: novel });
    } finally { store.closeAll(); }
  });

  it("rolls back both texts even on a failure after the episode write", () => {
    const { store, projectId, adoption, before } = fixture();
    store.withProjectDb(projectId, (db) => db.exec(
      "CREATE TRIGGER fail_save BEFORE UPDATE ON projects BEGIN SELECT RAISE(ABORT, '模拟保存失败'); END;",
    ));
    expect(() => store.updateEpisode(adoption)).toThrow("模拟保存失败");
    expect(store.openProject(projectId).episodes[0]).toEqual(before.episodes[0]);
  });

  it("does not infer a source from a creative brief or accept a stale draft over a later edit", () => {
    const brief = "请写一段短剧：阿宁深夜来到渡口。";
    const { store, projectId, ids, adoption } = fixture(brief);
    expect(() => store.updateEpisode(adoption)).toThrow("改编原文或剧本为空");
    store.updateEpisode({ ...ids, expectedScriptText: brief, scriptText: draftA });
    expect(() => store.updateEpisode(adoption)).toThrow("正文已经变化");
    expect(store.openProject(projectId).episodes[0]).toMatchObject({ scriptText: draftA, adaptationSourceText: null });
  });
});
