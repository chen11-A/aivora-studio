import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addAndSelectSyntheticTake } from "./director-test-helpers";
import { scoreProposedAgainstExisting } from "../../shared/shot-matcher";
import type { DirectorProposedShot } from "../../shared/types/jobs";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { parseDirectorProposalJson } from "./director-prompt";
import { DirectorService } from "./director-service";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";

const roots: string[] = []; const closers: Array<() => void> = [];
afterEach(() => { closers.splice(0).forEach((close) => close()); roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })); });
const cases = ["similar-leading-insert", "in-place-rewrite", "unrelated-leading-insert", "stable-source-anchors", "stable-shot-ids"] as const;

describe("director apply persists the correct legacy shot identity after paragraph shifts", () => {
  it.each(cases)("%s: real SQLite apply and reopen", (name) => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-director-span-")); roots.push(root);
    const projects = new ProjectStore(path.join(root, "projects"));
    const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
    const config = new GlobalConfigStore(path.join(root, "config"), vault);
    closers.push(() => { projects.closeAll(); config.close(); });
    const director = new DirectorService(projects, config, new OAuthManager(config, async () => undefined));
    const initial = projects.createProject({ name: `span-${name}`, aspectRatio: "16:9", initialScript: "雨太大了。\n\n坐下喝口热茶。" });
    const projectId = initial.project.id; const episodeId = initial.episodes[0]!.id; const scene = initial.scenes[0]!;
    const oldIds = [initial.shots[0]!.id, projects.createShot({ projectId, episodeId, sceneId: scene.id }).id];
    const oldContent: DirectorProposedShot[] = [
      { title: "镜 01 · 雨夜入店", scale: "中景", cameraMove: "固定", durationSec: 4, visualPrompt: "林晚站在书店门口，抬手收伞。", dialogue: "雨太大了", speaker: "林晚", subtitle: "雨太大了", sourceExcerpt: "", characters: ["林晚"], sourceSpan: { paragraphStart: 0, paragraphEnd: 0 } },
      { title: "镜 02 · 热茶", scale: "近景", cameraMove: "固定", durationSec: 4, visualPrompt: "沈砚放下青瓷杯，示意来客落座。", dialogue: "坐下喝口热茶", speaker: "沈砚", subtitle: "坐下喝口热茶", sourceExcerpt: "", characters: ["沈砚"], sourceSpan: { paragraphStart: 1, paragraphEnd: 1 } },
    ];
    oldContent.forEach((shot, i) => {
      projects.updateShot({ projectId, shotId: oldIds[i]!, title: shot.title, visualPrompt: shot.visualPrompt, dialogue: shot.dialogue, speaker: shot.speaker,
        speakerStatus: "confirmed", durationSec: 4, sourceSpan: shot.sourceSpan, subtitle: `手修字幕${i + 1}` });
      // Synthetic take records/files test ownership, not media decoding; the database is real SQLite.
      addAndSelectSyntheticTake(projects, { projectId, shotId: oldIds[i]!, kind: "video", label: `old-video-${i}` });
      addAndSelectSyntheticTake(projects, { projectId, shotId: oldIds[i]!, kind: "speech", label: `old-speech-${i}` });
    });
    if (name === "stable-source-anchors") projects.withProjectDb(projectId, (db) => oldIds.forEach((id, i) => db.run("UPDATE shots SET source_anchor = ? WHERE id = ?", `stable-${i}`, id)));
    const before = projects.openProject(projectId); const oldShots = oldIds.map((id) => before.shots.find((s) => s.id === id)!);
    const inserted = name !== "in-place-rewrite";
    const nextOld = oldContent.map((shot, i): DirectorProposedShot => ({ ...shot, subtitle: "新提案默认字幕不得覆盖手修", sourceSpan: { paragraphStart: i + Number(inserted), paragraphEnd: i + Number(inserted) },
      ...(name === "stable-source-anchors" ? { sourceAnchor: `stable-${i}` } : {}),
      ...(name === "stable-shot-ids" ? { existingShotId: oldIds[i] } : {}),
      ...(name === "in-place-rewrite" && i === 0 ? { dialogue: "我先把窗关上" } : {}) }));
    const newTop: DirectorProposedShot = { ...oldContent[0]!, dialogue: "我先把窗关上", subtitle: "我先把窗关上", sourceSpan: { paragraphStart: 0, paragraphEnd: 0 },
      ...(name === "unrelated-leading-insert" ? { title: "镜 01 · 老街远景", visualPrompt: "空街霓虹灯闪烁，积水倒映夜色。", dialogue: "", speaker: "", subtitle: "新开头字幕", characters: [] } : {}) };
    const proposedShots = inserted ? [newTop, ...nextOld] : nextOld;
    const scriptText = proposedShots.map((s) => `${s.visualPrompt}${s.dialogue}`).join("\n\n");
    projects.updateEpisode({ projectId, episodeId, scriptText });
    const ready = projects.openProject(projectId);
    const proposal = stampDirectorProposalSnapshot(ready, episodeId, parseDirectorProposalJson(JSON.stringify({ scenes: [{ title: scene.title, summary: "段落插入回归", shots: proposedShots }] }), "local fixture"));
    const scores = { samePosition: scoreProposedAgainstExisting(newTop, oldShots[0]!), shiftedOriginal: scoreProposedAgainstExisting(nextOld[0]!, oldShots[0]!) };
    if (name === "similar-leading-insert") expect(scores).toEqual({ samePosition: 97, shiftedOriginal: 177 });
    const applied = director.applyProposal({ projectId, episodeId, proposal }); expect(applied.ok, applied.message).toBe(true);
    projects.closeAll();
    const after = projects.openProject(projectId); // Persistence evidence, not merely returned DTO/matcher output.
    const shots = after.shots.filter((s) => s.episodeId === episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
    const evidence = { name, projectId, episodeId, scores, sqliteEngine: projects.withProjectDb(projectId, (db) => db.engine), applied: { ok: applied.ok, archivedTakesCount: applied.archivedTakesCount },
      before: oldShots.map((s) => ({ id: s.id, sourceAnchor: s.sourceAnchor, sourceSpan: s.sourceSpan, dialogue: s.dialogue, subtitle: s.subtitle, selectedImageTakeId: s.selectedImageTakeId, selectedVideoTakeId: s.selectedVideoTakeId, selectedSpeechTakeId: s.selectedSpeechTakeId })),
      after: shots.map((s) => ({ id: s.id, sourceSpan: s.sourceSpan, dialogue: s.dialogue, subtitle: s.subtitle, selectedImageTakeId: s.selectedImageTakeId, selectedVideoTakeId: s.selectedVideoTakeId, selectedSpeechTakeId: s.selectedSpeechTakeId })) };
    const artifacts = process.env.AIVORA_DIRECTOR_SPAN_EVIDENCE;
    if (artifacts) { mkdirSync(artifacts, { recursive: true }); writeFileSync(path.join(artifacts, `${name}.json`), JSON.stringify(evidence, null, 2)); projects.closeAll(); const destination = path.join(artifacts, `${name}-projects`); rmSync(destination, { recursive: true, force: true }); cpSync(path.join(root, "projects"), destination, { recursive: true }); }
    expect(evidence.sqliteEngine).toBe("node:sqlite");
    expect(shots).toHaveLength(inserted ? 3 : 2);
    if (inserted) {
      expect(oldIds).not.toContain(shots[0]!.id);
      expect(shots[0]!.selectedVideoTakeId).toBeNull(); expect(shots[0]!.selectedSpeechTakeId).toBeNull();
      expect(shots[0]!.subtitle).toBe(newTop.subtitle); expect(shots[0]!.dialogue).toBe(newTop.dialogue);
      expect(oldShots.map((s) => s.selectedImageTakeId).filter(Boolean)).not.toContain(shots[0]!.selectedImageTakeId);
    }
    oldShots.forEach((old, i) => {
      const kept = shots[i + Number(inserted)]!;
      expect(kept.id).toBe(old.id); expect(kept.selectedVideoTakeId).toBe(old.selectedVideoTakeId); expect(kept.selectedSpeechTakeId).toBe(old.selectedSpeechTakeId);
      expect(kept.subtitle).toBe(old.subtitle); expect(kept.selectedImageTakeId).toBe(old.selectedImageTakeId);
      expect(kept.dialogue).toBe(nextOld[i]!.dialogue); expect(kept.sourceSpan).toEqual(nextOld[i]!.sourceSpan);
      expect(after.takes.find((t) => t.id === old.selectedVideoTakeId)?.shotId).toBe(old.id);
      expect(after.takes.find((t) => t.id === old.selectedSpeechTakeId)?.shotId).toBe(old.id);
    });
  });
});

it("preserves selected takes across scene-scoped dialogue rewrites after SQLite reopen", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-director-scoped-span-"));
  roots.push(root);
  const projects = new ProjectStore(path.join(root, "projects"));
  const vault = createSecretVault({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "dpapi",
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  });
  const config = new GlobalConfigStore(path.join(root, "config"), vault);
  closers.push(() => { projects.closeAll(); config.close(); });
  const director = new DirectorService(projects, config, new OAuthManager(config, async () => undefined));
  const initial = projects.createProject({ name: "scoped-span", aspectRatio: "16:9", initialScript: "书店内。\n\n书店外。" });
  const projectId = initial.project.id;
  const episodeId = initial.episodes[0]!.id;
  projects.createAsset({ projectId, kind: "character", name: "林晚" });
  const sceneA = initial.scenes[0]!;
  const sceneB = "scn_scoped_span_b";
  projects.withProjectDb(projectId, (db) => {
    db.run("UPDATE scenes SET title = ?, paragraph_start = ?, paragraph_end = ? WHERE id = ?", "书店内", 0, 1, sceneA.id);
    db.run("INSERT INTO scenes (id, episode_id, order_index, title, paragraph_start, paragraph_end) VALUES (?, ?, ?, ?, ?, ?)", sceneB, episodeId, 1, "书店外", 2, 2);
  });
  const ids = [
    initial.shots[0]!.id,
    projects.createShot({ projectId, episodeId, sceneId: sceneA.id }).id,
    projects.createShot({ projectId, episodeId, sceneId: sceneB }).id,
  ];
  const base: DirectorProposedShot = {
    title: "雨夜窗边", scale: "中景", cameraMove: "固定", durationSec: 4,
    visualPrompt: "雨夜，林晚站在书店窗边。", dialogue: "等雨停了再走", speaker: "林晚",
    subtitle: "等雨停了再走", sourceExcerpt: "", characters: ["林晚"],
  };
  for (const [index, id] of ids.entries()) {
    projects.updateShot({
      projectId, shotId: id, title: base.title, visualPrompt: base.visualPrompt,
      dialogue: base.dialogue, speaker: base.speaker, speakerStatus: "confirmed",
      subtitle: `手修字幕${index + 1}`, durationSec: 4,
      ...(index < 2 ? { sourceSpan: { paragraphStart: index, paragraphEnd: index } } : {}),
    });
    addAndSelectSyntheticTake(projects, { projectId, shotId: id, kind: "video", label: `old-video-${index}` });
    addAndSelectSyntheticTake(projects, { projectId, shotId: id, kind: "speech", label: `old-speech-${index}` });
  }
  projects.updateEpisode({ projectId, episodeId, scriptText: "我先把窗关上。\n\n我先把窗关上。\n\n等雨停了再走。" });
  const before = projects.openProject(projectId);
  const proposal = stampDirectorProposalSnapshot(before, episodeId, parseDirectorProposalJson(JSON.stringify({
    scenes: [
      { title: "书店内", summary: "书店内", existingSceneId: sceneA.id, shots: [0, 1].map((i) => ({
        ...base, dialogue: "我先把窗关上", subtitle: "不覆盖手修字幕",
        sourceSpan: { paragraphStart: i, paragraphEnd: i },
      })) },
      { title: "书店外", summary: "书店外", existingSceneId: sceneB, shots: [base] },
    ],
  }), "local scoped regression"));
  const result = director.applyProposal({ projectId, episodeId, proposal });
  expect(result.ok, result.message).toBe(true);
  expect(result.archivedTakesCount).toBe(0);
  projects.closeAll();
  const after = projects.openProject(projectId);
  expect(after.shots.map((shot) => shot.id)).toEqual(ids);
  expect(after.shots.map((shot) => shot.sceneId)).toEqual([sceneA.id, sceneA.id, sceneB]);
  expect(after.shots.map((shot) => shot.dialogue)).toEqual(["我先把窗关上", "我先把窗关上", base.dialogue]);
  for (const id of ids) {
    const old = before.shots.find((shot) => shot.id === id)!;
    const kept = after.shots.find((shot) => shot.id === id)!;
    expect(Boolean(old.selectedVideoTakeId && old.selectedSpeechTakeId)).toBe(true);
    expect(kept.selectedVideoTakeId).toBe(old.selectedVideoTakeId);
    expect(kept.selectedSpeechTakeId).toBe(old.selectedSpeechTakeId);
    expect(kept.subtitle).toBe(old.subtitle);
    expect(after.takes.find((take) => take.id === old.selectedVideoTakeId)?.shotId).toBe(id);
    expect(after.takes.find((take) => take.id === old.selectedSpeechTakeId)?.shotId).toBe(id);
  }
});
