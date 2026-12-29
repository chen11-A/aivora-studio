import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { applyDirectorProposalToDb } from "./director-apply";
import { resolveDirectorCharacterIdentities } from "./director-character-identity";
import { inspectDirectorProposalInDb } from "./director-inspect-proposal";
import { parseDirectorProposalJson } from "./director-prompt";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "speaker-identity-"));
  const store = new ProjectStore(root);
  const script = "林晚和沈砚交接。她递出钥匙。";
  const ws = store.createProject({ name: "双人", aspectRatio: "16:9", initialScript: script });
  const projectId = ws.project.id;
  const episodeId = ws.episodes[0]!.id;
  const shotId = ws.shots[0]!.id;
  const actor = store.createAsset({ projectId, kind: "character", name: "林晚" });
  const other = store.createAsset({ projectId, kind: "character", name: "沈砚" });
  const prop = store.createAsset({ projectId, kind: "prop", name: "钥匙" });
  const turns = [
    { id: "a", speaker: actor.name, speakerAssetId: actor.id, text: "给你。" },
    { id: "b", speaker: other.name, speakerAssetId: other.id, text: "收到。", isOffScreen: true },
  ];
  const proposal = (secondId: string) => {
    const input = parseDirectorProposalJson(JSON.stringify({
      assets: [],
      scenes: [{ title: "门口", summary: script, shots: [{
        title: "交接", scale: "近景", cameraMove: "固定", durationSec: 4,
        visualPrompt: script, dialogue: "", speaker: "", subtitle: "", characters: ["林晚", "沈砚"],
      }] }],
    }), "测试");
    Object.assign(input.scenes[0]!.shots[0]!, {
      dialogueTurns: [turns[0]!, { ...turns[1]!, speakerAssetId: secondId }],
    });
    return stampDirectorProposalSnapshot(store.openProject(projectId), episodeId, input);
  };
  return { root, store, projectId, episodeId, shotId, actor, other, prop, turns, proposal, script };
}

describe("R16 明确的说话人绑定", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(); });
  afterEach(() => {
    f.store.closeAll();
    rmSync(f.root, { recursive: true, force: true });
  });

  it("同名道具不能当说话人，作者可以指定同名角色", () => {
    const { store, projectId, shotId, actor } = f;
    const prop = store.createAsset({ projectId, kind: "prop", name: actor.name });
    const input = { projectId, shotId, speaker: actor.name, speakerAssetId: actor.id };
    expect(store.updateShot(input).speakerAssetId).toBe(actor.id);
    expect(() => store.updateShot({ ...input, speakerAssetId: prop.id })).toThrow(/角色/);
    expect(store.openProject(projectId).shots[0]!.speakerAssetId).toBe(actor.id);
  });

  it("旧 ID 失效时仍能改标题和清空绑定，但不能再次显式绑定", () => {
    const { store, projectId, shotId, prop } = f;
    store.withProjectDb(projectId, (db) =>
      db.run("UPDATE shots SET speaker_asset_id=? WHERE id=?", prop.id, shotId));
    expect(store.updateShot({ projectId, shotId, title: "保留" }).speakerAssetId).toBe(prop.id);
    expect(store.updateShot({ projectId, shotId, speakerAssetId: null }).speakerAssetId).toBeNull();
    expect(() => store.updateShot({ projectId, shotId, speakerAssetId: "deleted" })).toThrow(/角色/);
  });

  it("多人交接中第二句错误角色不覆盖上一版，画外音与未定代词可以保留", () => {
    const { store, projectId, shotId, turns, prop } = f;
    const input = { projectId, shotId, dialogueTurns: turns, speaker: "她", speakerAssetId: null };
    expect(store.updateShot(input).dialogueTurns).toEqual(turns);
    expect(() => store.updateShot({ ...input, title: "错误覆盖",
      dialogueTurns: [turns[0]!, { ...turns[1]!, speakerAssetId: prop.id }],
    })).toThrow(/角色/);
    const saved = store.openProject(projectId).shots[0]!;
    expect(saved.title).not.toBe("错误覆盖");
    expect(saved.dialogueTurns).toEqual(turns);
    expect(saved.speakerAssetId).toBeNull();
  });

  it("导演检查和落库同时拒绝逐句道具 ID，修正后可采纳", () => {
    const { store, projectId, episodeId, proposal, prop, other } = f;
    const input = { projectId, episodeId, proposal: proposal(prop.id) };
    const before = store.openProject(projectId);
    const report = inspectDirectorProposalInDb(store, input);
    const rejected = applyDirectorProposalToDb(store, input);
    expect.soft(report.characterValidationPassed).toBe(false);
    expect.soft(report.characterIssues).toContainEqual(expect.objectContaining({ name: other.name, kind: "invalid_speaker_id" }));
    expect(rejected).toMatchObject({ ok: false, message: expect.stringMatching(/角色 ID/) });
    expect(store.openProject(projectId).shots).toEqual(before.shots);
    const accepted = applyDirectorProposalToDb(store, {
      ...input, characterResolutions: { [other.name]: { action: "bind_existing", targetAssetId: other.id } },
    });
    expect(accepted).toMatchObject({ ok: true });
    expect(store.openProject(projectId).shots[0]!.dialogueTurns).toEqual(f.turns);
  });

  it("当前作品的角色可用，其他作品的原始绑定不可用", () => {
    const { store, projectId, shotId, other, proposal, script } = f;
    const foreign = store.createProject({ name: "他作", aspectRatio: "16:9" }).project.id;
    const actor = store.createAsset({ projectId: foreign, kind: "character", name: other.name });
    expect(() => store.updateShot({ projectId, shotId, speakerAssetId: actor.id })).toThrow(/当前作品/);
    const assets = store.openProject(projectId).assets.map((item) => item.id === other.id ? actor : item);
    expect(resolveDirectorCharacterIdentities(proposal(actor.id), assets, script, new Set()).ok).toBe(false);
    expect(resolveDirectorCharacterIdentities(proposal(other.id), store.openProject(projectId).assets, script, new Set()).ok).toBe(true);
  });

  it("作者选择同名新建角色后，不再沿用逐句道具 ID", () => {
    const { store, projectId, proposal, script, turns } = f;
    const prop = store.createAsset({ projectId, kind: "prop", name: "青玉" });
    const input = proposal(prop.id);
    Object.assign(input.scenes[0]!.shots[0]!, {
      dialogueTurns: [turns[0]!, { ...turns[1]!, speaker: prop.name, speakerAssetId: prop.id }],
    });
    const resolved = resolveDirectorCharacterIdentities(input, store.openProject(projectId).assets,
      script, new Set(), { 青玉: { action: "create_character", provenance: "作者确认青玉是人名" } });
    expect(resolved.ok).toBe(true);
    expect(resolved.proposal.scenes[0]!.shots[0]).toMatchObject({
      dialogueTurns: [turns[0]!, { speaker: "青玉", speakerAssetId: null }],
    });
  });
});
