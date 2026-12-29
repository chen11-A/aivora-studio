import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateTakeVisualSpecNotice } from "../../shared/visual-spec-freshness";
import {
  getEffectiveVisualSpecDigest,
  resolveEffectiveVisualSpec,
} from "../skills/visual-spec-snapshot";
import { ProjectStore } from "./project-store";
import { hasUnknownProjectMigrations } from "./schema-compatibility";
import {
  computeVisualSpecImpact,
  freezeVisualSpecVersion,
  getTakeVisualSpecProvenance,
  listTakeVisualSpecProvenanceForShot,
  listVisualSpecVersions,
  loadLatestVisualSpecs,
  recordTakeVisualSpecProvenance,
  saveVisualSpecVersion,
} from "./visual-spec-store";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function createTempStore() {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v33-vspec-"));
  const store = new ProjectStore(path.join(root, "ws"));
  cleanups.push(() => {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, store };
}

describe("R51 visual spec versions, 3-level inheritance, freeze lock & take provenance", () => {
  it("applies migration v3.3.0_024 cleanly without adding columns to takes and enforces append-only/freeze triggers", () => {
    const { store } = createTempStore();
    const ws = store.createProject({ name: "视觉规范测试", aspectRatio: "16:9" });
    const projectId = ws.project.id;

    store.withProjectDb(projectId, (db) => {
      expect(hasUnknownProjectMigrations(db)).toBe(false);
      const takeCols = db.all<{ name: string }>("PRAGMA table_info(takes)").map((c) => c.name);
      expect(takeCols).not.toContain("visual_spec_snapshot_json");

      const v1 = saveVisualSpecVersion(db, {
        projectId,
        scope: "project",
        scopeId: projectId,
        expectedRevision: 0,
        content: { palette: "冷灰蓝", lighting: "散射天光" },
        reason: "作品基调初版",
      });
      expect(v1.revision).toBe(1);
      expect(v1.frozen).toBe(false);

      // Optimistic concurrency rejects stale expectedRevision
      expect(() =>
        saveVisualSpecVersion(db, {
          projectId,
          scope: "project",
          scopeId: projectId,
          expectedRevision: 0,
          content: { palette: "暖金" },
        }),
      ).toThrow(/已被其他修改更新/);

      // Append-only SQLite trigger rejects rewriting content_json on existing revision
      expect(() =>
        db.run(
          "UPDATE visual_spec_versions SET content_json = '{}' WHERE project_id = ? AND revision = 1",
          projectId,
        ),
      ).toThrow(/append-only/);

      // Append revision 2
      const v2 = saveVisualSpecVersion(db, {
        projectId,
        scope: "project",
        scopeId: projectId,
        expectedRevision: 1,
        content: { palette: "雨夜冷青", lighting: "室内暖灯" },
        reason: "统一雨夜主调",
      });
      expect(v2.revision).toBe(2);
      expect(listVisualSpecVersions(db, { projectId, scope: "project", scopeId: projectId })).toHaveLength(2);

      // Freeze revision 2
      const frozen = freezeVisualSpecVersion(db, {
        projectId,
        scope: "project",
        scopeId: projectId,
        expectedRevision: 2,
      });
      expect(frozen.frozen).toBe(true);

      // Frozen version cannot be modified via saveVisualSpecVersion OR unfrozen via SQLite UPDATE
      expect(() =>
        saveVisualSpecVersion(db, {
          projectId,
          scope: "project",
          scopeId: projectId,
          expectedRevision: 2,
          content: { palette: "试图修改冻结版" },
        }),
      ).toThrow(/已冻结/);

      expect(() =>
        db.run(
          "UPDATE visual_spec_versions SET frozen = 0 WHERE project_id = ? AND revision = 2",
          projectId,
        ),
      ).toThrow(/frozen visual spec/);

      // Deleting the parent project still succeeds cleanly (no BEFORE DELETE trigger conflict)
      expect(() => db.run("DELETE FROM projects WHERE id = ?", projectId)).not.toThrow();
    });
  });

  it("resolves shot > scene > project inheritance, lists affected scenes/shots on project edit, and keeps existing takes valid", () => {
    const { store } = createTempStore();
    const ws = store.createProject({ name: "三级继承测试", aspectRatio: "9:16" });
    const projectId = ws.project.id;
    const epId = ws.episodes[0]!.id;
    const sceneId = ws.scenes[0]!.id;
    const shot1 = ws.shots[0]!;
    const shot2 = store.createShot({ projectId, episodeId: epId, sceneId });
    const refAsset = store.createAsset({
      projectId,
      kind: "scene",
      name: "雨夜书房样张",
      description: "潮湿木质纹理",
    });

    store.withProjectDb(projectId, (db) => {
      saveVisualSpecVersion(db, {
        projectId,
        scope: "project",
        scopeId: projectId,
        expectedRevision: 0,
        content: {
          palette: "作品冷蓝",
          materials: "作品胶片颗粒",
          lighting: "作品柔光",
          composition: "作品中景平衡",
          exceptions: "作品总则",
          referenceAssetIds: [refAsset.id],
        },
        reason: "作品 v1",
      });
      saveVisualSpecVersion(db, {
        projectId,
        scope: "scene",
        scopeId: sceneId,
        expectedRevision: 0,
        content: {
          lighting: "场次窗侧暖光",
          exceptions: "书房内暖色例外",
        },
        reason: "场次 v1",
      });
      saveVisualSpecVersion(db, {
        projectId,
        scope: "shot",
        scopeId: shot1.id,
        expectedRevision: 0,
        content: {
          composition: "镜头低机位特写",
          exceptions: "本镜闪回降饱和",
        },
        reason: "镜头 v1",
      });
    });

    const freshWs = store.openProject(projectId);
    // Works with 2-argument signature resolveEffectiveVisualSpec(ws, shotId) directly!
    const eff1 = resolveEffectiveVisualSpec(freshWs, shot1.id);
    expect(eff1.effective.palette).toBe("作品冷蓝");
    expect(eff1.effective.materials).toBe("作品胶片颗粒");
    expect(eff1.effective.lighting).toBe("场次窗侧暖光");
    expect(eff1.effective.composition).toBe("镜头低机位特写");
    expect(eff1.fieldSources).toEqual({
      palette: "project",
      materials: "project",
      lighting: "scene",
      composition: "shot",
    });
    expect(eff1.effective.exceptions).toContain("project: 作品总则");
    expect(eff1.effective.exceptions).toContain("scene: 书房内暖色例外");
    expect(eff1.effective.exceptions).toContain("shot: 本镜闪回降饱和");
    expect(eff1.references.map((r) => r.assetId)).toEqual([refAsset.id]);
    expect(getEffectiveVisualSpecDigest(freshWs, shot1.id)).toBe(eff1.digest);

    // Shot 2 inherits project + scene without shot1's override
    const eff2 = resolveEffectiveVisualSpec(freshWs, shot2.id, { projects: store });
    expect(eff2.effective.composition).toBe("作品中景平衡");
    expect(eff2.effective.lighting).toBe("场次窗侧暖光");
    expect(eff2.digest).not.toBe(eff1.digest);

    // Impact report when editing project lists affected scenes & shots
    const latest = store.withProjectDb(projectId, (db) => loadLatestVisualSpecs(db, projectId));
    const impact = computeVisualSpecImpact(
      freshWs,
      { scope: "project", scopeId: projectId },
      latest,
    );
    expect(impact.affectedScenes.map((s) => s.id)).toContain(sceneId);
    expect(impact.affectedShots.map((s) => s.id)).toEqual(
      expect.arrayContaining([shot1.id, shot2.id]),
    );
    expect(impact.note).toContain("已有素材全部保留");

    // Record take provenance in standalone table, then update project visual spec
    const existingTake = freshWs.takes[0]!;
    store.withProjectDb(projectId, (db) => {
      recordTakeVisualSpecProvenance(db, {
        takeId: existingTake.id,
        projectId,
        shotId: shot1.id,
        effectiveSpecDigest: eff1.digest,
      });
      saveVisualSpecVersion(db, {
        projectId,
        scope: "project",
        scopeId: projectId,
        expectedRevision: 1,
        content: {
          palette: "作品改版高反差",
          materials: "作品胶片颗粒",
          lighting: "作品柔光",
          composition: "作品中景平衡",
          referenceAssetIds: [refAsset.id],
        },
        reason: "作品 v2",
      });
    });

    const updatedWs = store.openProject(projectId);
    // Existing take remains intact & selected — NEVER invalidated
    expect(updatedWs.takes.find((t) => t.id === existingTake.id)?.isSelected).toBe(true);

    const updatedDigest = getEffectiveVisualSpecDigest(updatedWs, shot1.id, { projects: store });
    expect(updatedDigest).not.toBe(eff1.digest);

    const prov = store.withProjectDb(projectId, (db) => getTakeVisualSpecProvenance(db, existingTake.id));
    expect(prov?.effectiveSpecDigest).toBe(eff1.digest);
    expect(
      store.withProjectDb(projectId, (db) =>
        listTakeVisualSpecProvenanceForShot(db, projectId, shot1.id),
      ),
    ).toHaveLength(1);

    // Freshness check produces advisory notice only
    const notice = evaluateTakeVisualSpecNotice({
      currentDigest: updatedDigest,
      currentLayerCount: 3,
      provenance: prov,
    });
    expect(notice.status).toBe("drifted");
    expect(notice.notice).toContain("已有素材保持有效");
  });
});
