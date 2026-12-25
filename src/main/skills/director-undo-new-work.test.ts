import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import {
  applyDirectorProposalToDb,
  inspectDirectorUndoStatus,
  migrateLegacyDirectorUndoToReadOnly,
  undoDirectorApplyInDb,
} from "./director-apply";
import { parseDirectorProposalJson } from "./director-prompt";
import { saveDirectorProposalBaseline } from "./director-proposal-baseline";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";

it.each(["shot", "scene", "episode", "insert", "delete", "other-shot"] as const)(
  "refuses to overwrite post-apply %s changes after restart",
  (kind) => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-undo-new-"));
    const store = new ProjectStore(root);
    try {
      const ws = store.createProject({
        name: "新工作",
        aspectRatio: "16:9",
        initialScript: "一盏灯。\n远处的雨。",
      });
      const pid = ws.project.id;
      const ep = ws.episodes[0]!.id;
      const original = ws.shots[0]!;
      const proposal = stampDirectorProposalSnapshot(
        ws,
        ep,
        parseDirectorProposalJson(
          JSON.stringify({
            scenes: [
              {
                title: "街道",
                shots: [
                  {
                    existingShotId: original.id,
                    title: "第一镜",
                    scale: "中景",
                    cameraMove: "固定",
                    durationSec: 3,
                    visualPrompt: "一盏灯。",
                    dialogue: "",
                    speaker: "",
                    subtitle: "",
                    characters: [],
                  },
                  {
                    title: "第二镜",
                    scale: "中景",
                    cameraMove: "固定",
                    durationSec: 3,
                    visualPrompt: "远处的雨。",
                    dialogue: "",
                    speaker: "",
                    subtitle: "",
                    characters: [],
                  },
                ],
              },
            ],
          }),
          "测试",
        ),
      );
      saveDirectorProposalBaseline(store, ws, proposal);
      const result = applyDirectorProposalToDb(store, { projectId: pid, episodeId: ep, proposal });
      expect(result.ok, result.message).toBe(true);
      const after = store.openProject(pid);
      const target = after.shots
        .filter((s) => s.episodeId === ep)
        .sort((a, b) => a.orderIndex - b.orderIndex);
      if (kind === "shot") {
        store.updateShot({ projectId: pid, shotId: target[0]!.id, visualPrompt: "用户新改动" });
      }
      if (kind === "other-shot") {
        store.updateShot({ projectId: pid, shotId: target[1]!.id, subtitle: "邻镜新字幕" });
      }
      if (kind === "scene") {
        store.withProjectDb(pid, (db) =>
          db.run("UPDATE scenes SET summary = '场次新工作' WHERE id = ?", target[0]!.sceneId),
        );
      }
      if (kind === "episode") {
        store.updateEpisode({ projectId: pid, episodeId: ep, title: "新集名" });
      }
      if (kind === "insert") {
        store.createShot({ projectId: pid, episodeId: ep, sceneId: target[0]!.sceneId });
      }
      if (kind === "delete") {
        store.deleteShot({ projectId: pid, shotId: target[1]!.id });
      }
      const beforeUndo = store.openProject(pid);
      store.closeAll();
      const resultUndo = undoDirectorApplyInDb(store, { projectId: pid, undoToken: result.undoToken! });
      expect(resultUndo.ok).toBe(false);
      const current = store.openProject(pid);
      expect(current.shots).toEqual(beforeUndo.shots);
      expect(current.scenes).toEqual(beforeUndo.scenes);
      expect(current.episodes).toEqual(beforeUndo.episodes);
    } finally {
      store.closeAll();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("allows undo when only an unrelated episode changed", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-undo-other-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "其他集", aspectRatio: "16:9", initialScript: "雨。" });
    const pid = ws.project.id;
    const ep = ws.episodes[0]!.id;
    const second = store.createEpisode(pid, "第二集");
    const before = store.openProject(pid);
    const proposal = stampDirectorProposalSnapshot(
      before,
      ep,
      parseDirectorProposalJson(
        JSON.stringify({
          scenes: [
            {
              title: "雨",
              shots: [
                {
                  title: "雨",
                  scale: "中景",
                  cameraMove: "固定",
                  durationSec: 3,
                  visualPrompt: "雨。",
                  dialogue: "",
                  speaker: "",
                  subtitle: "",
                  characters: [],
                },
              ],
            },
          ],
        }),
        "测试",
      ),
    );
    saveDirectorProposalBaseline(store, before, proposal);
    const result = applyDirectorProposalToDb(store, { projectId: pid, episodeId: ep, proposal });
    expect(result.ok, result.message).toBe(true);
    store.updateEpisode({ projectId: pid, episodeId: second.id, title: "第二集的新名字" });
    const undone = undoDirectorApplyInDb(store, { projectId: pid, undoToken: result.undoToken! });
    expect(undone.ok, undone.message).toBe(true);
    expect(store.openProject(pid).episodes.find((e) => e.id === second.id)?.title).toBe("第二集的新名字");
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps an auto-created prop subsequently referenced by another episode", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-undo-shared-asset-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "共用道具", aspectRatio: "16:9", initialScript: "纸伞。" });
    const pid = ws.project.id;
    const ep = ws.episodes[0]!.id;
    const second = store.createEpisode(pid, "第二集");
    const w2 = store.openProject(pid);
    const scene = w2.scenes.find((s) => s.episodeId === second.id)!;
    const other = store.createShot({ projectId: pid, episodeId: second.id, sceneId: scene.id });
    const before = store.openProject(pid);
    const proposal = stampDirectorProposalSnapshot(
      before,
      ep,
      parseDirectorProposalJson(
        JSON.stringify({
          assets: [{ kind: "prop", name: "纸伞", description: "" }],
          scenes: [
            {
              title: "雨",
              shots: [
                {
                  title: "雨",
                  scale: "中景",
                  cameraMove: "固定",
                  durationSec: 3,
                  visualPrompt: "纸伞。",
                  dialogue: "",
                  speaker: "",
                  subtitle: "",
                  characters: [],
                },
              ],
            },
          ],
        }),
        "测试",
      ),
    );
    saveDirectorProposalBaseline(store, before, proposal);
    const result = applyDirectorProposalToDb(store, { projectId: pid, episodeId: ep, proposal });
    expect(result.ok, result.message).toBe(true);
    const prop = store.openProject(pid).assets.find((asset) => asset.name === "纸伞" && asset.kind === "prop")!;
    expect(prop).toBeDefined();
    store.updateShot({ projectId: pid, shotId: other.id, propAssetIds: [prop.id] });
    const undone = undoDirectorApplyInDb(store, { projectId: pid, undoToken: result.undoToken! });
    expect(undone.ok, undone.message).toBe(true);
    const after = store.openProject(pid);
    expect(after.assets.some((asset) => asset.id === prop.id)).toBe(true);
    expect(after.shots.find((s) => s.id === other.id)?.propAssetIds).toContain(prop.id);
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

it("restores all original scene columns instead of silently discarding scene references", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-undo-scene-columns-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "场次恢复", aspectRatio: "16:9", initialScript: "雨。" });
    const pid = ws.project.id;
    const ep = ws.episodes[0]!.id;
    store.withProjectDb(pid, (db) => {
      db.exec(
        "ALTER TABLE scenes ADD COLUMN local_extra_note TEXT; ALTER TABLE scenes ADD COLUMN local_extra_blob BLOB",
      );
      db.run(
        "UPDATE scenes SET location_zone_id = ?, location_zone_label = ?, scene_ref_asset_ids_json = ?, local_extra_note = ?, local_extra_blob = ? WHERE id = ?",
        "zone-source",
        "原场次",
        '["scene-ref"]',
        "原有扩展列",
        Buffer.from([0, 127, 255]),
        ws.scenes[0]!.id,
      );
    });
    const before = store.openProject(pid);
    const proposal = stampDirectorProposalSnapshot(
      before,
      ep,
      parseDirectorProposalJson(
        JSON.stringify({
          scenes: [
            {
              title: "雨",
              shots: [
                {
                  title: "雨",
                  scale: "中景",
                  cameraMove: "固定",
                  durationSec: 3,
                  visualPrompt: "雨。",
                  dialogue: "",
                  speaker: "",
                  subtitle: "",
                  characters: [],
                },
              ],
            },
          ],
        }),
        "测试",
      ),
    );
    saveDirectorProposalBaseline(store, before, proposal);
    const result = applyDirectorProposalToDb(store, { projectId: pid, episodeId: ep, proposal });
    expect(result.ok, result.message).toBe(true);
    store.closeAll();
    expect(undoDirectorApplyInDb(store, { projectId: pid, undoToken: result.undoToken! }).ok).toBe(true);
    const row = store.withProjectDb(pid, (db) =>
      db.get(
        "SELECT location_zone_id, location_zone_label, scene_ref_asset_ids_json, local_extra_note FROM scenes WHERE id = ?",
        ws.scenes[0]!.id,
      ),
    );
    expect(row).toEqual({
      location_zone_id: "zone-source",
      location_zone_label: "原场次",
      scene_ref_asset_ids_json: '["scene-ref"]',
      local_extra_note: "原有扩展列",
    });
    const blob = store.withProjectDb(pid, (db) =>
      db.get<{ local_extra_blob: Uint8Array }>(
        "SELECT local_extra_blob FROM scenes WHERE id = ?",
        ws.scenes[0]!.id,
      ),
    )!.local_extra_blob;
    expect([...blob]).toEqual([0, 127, 255]);
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

it("preserves paid speech turn records through apply and undo, and blocks deleting linked shots", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-undo-linked-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "关联记录", aspectRatio: "16:9", initialScript: "雨。" });
    const pid = ws.project.id;
    const ep = ws.episodes[0]!.id;
    const shot = ws.shots[0]!;
    store.withProjectDb(pid, (db) => {
      db.run(
        "INSERT INTO budget_ledger (id,project_id,kind,status,approval_id,dispatch_id,input_sha256,created_at,updated_at) VALUES ('undo-ledger',?,'speech','settled','undo-approval','undo-dispatch','hash','before','before')",
        pid,
      );
      db.run(
        "INSERT INTO speech_turn_jobs (approval_id,turn_id,project_id,shot_id,input_hash,ledger_id,status,media_path) VALUES ('undo-approval','turn',?,?,'hash','undo-ledger','succeeded','assets/speech.wav')",
        pid,
        shot.id,
      );
    });
    const before = store.openProject(pid);
    const proposal = stampDirectorProposalSnapshot(
      before,
      ep,
      parseDirectorProposalJson(
        JSON.stringify({
          scenes: [
            {
              title: "雨",
              shots: [
                {
                  existingShotId: shot.id,
                  title: shot.title,
                  scale: shot.scale,
                  cameraMove: shot.cameraMove,
                  durationSec: shot.durationSec,
                  visualPrompt: "雨。",
                  dialogue: "",
                  speaker: "",
                  subtitle: "",
                  characters: [],
                },
              ],
            },
          ],
        }),
        "测试",
      ),
    );
    saveDirectorProposalBaseline(store, before, proposal);
    const result = applyDirectorProposalToDb(store, { projectId: pid, episodeId: ep, proposal });
    expect(result.ok, result.message).toBe(true);
    store.closeAll();
    expect(undoDirectorApplyInDb(store, { projectId: pid, undoToken: result.undoToken! }).ok).toBe(true);
    store.withProjectDb(pid, (db) => {
      expect(db.get("SELECT ledger_id, status, media_path FROM speech_turn_jobs WHERE shot_id = ?", shot.id)).toEqual({
        ledger_id: "undo-ledger",
        status: "succeeded",
        media_path: "assets/speech.wav",
      });
    });

    // Attempting to delete the linked shot via another proposal must be blocked cleanly
    const second = store.createShot({ projectId: pid, episodeId: ep, sceneId: shot.sceneId });
    const current = store.openProject(pid);
    const deleteProposal = stampDirectorProposalSnapshot(
      current,
      ep,
      parseDirectorProposalJson(
        JSON.stringify({
          scenes: [
            {
              title: "新场",
              shots: [
                {
                  existingShotId: second.id,
                  title: "新镜",
                  scale: "中景",
                  cameraMove: "固定",
                  durationSec: 3,
                  visualPrompt: "雨。",
                  dialogue: "",
                  speaker: "",
                  subtitle: "",
                  characters: [],
                },
              ],
            },
          ],
        }),
        "测试",
      ),
    );
    saveDirectorProposalBaseline(store, current, deleteProposal);
    const blocked = applyDirectorProposalToDb(store, { projectId: pid, episodeId: ep, proposal: deleteProposal });
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toContain("关联记录");
    expect(store.openProject(pid).shots.some((s) => s.id === shot.id)).toBe(true);
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["missing_snapshot", "legacy_unverified"] as const)(
  "R09: refuses to mis-restore %s legacy undo records and safely migrates them to read-only archive",
  (mode) => {
    const root = mkdtempSync(path.join(tmpdir(), `aivora-legacy-undo-${mode}-`));
    const store = new ProjectStore(root);
    try {
      const ws = store.createProject({ name: "旧撤销迁移", aspectRatio: "16:9", initialScript: "灯火通明。" });
      const pid = ws.project.id;
      const ep = ws.episodes[0]!.id;
      const proposal = stampDirectorProposalSnapshot(
        ws,
        ep,
        parseDirectorProposalJson(
          JSON.stringify({
            scenes: [
              {
                title: "长街",
                shots: [
                  {
                    existingShotId: ws.shots[0]!.id,
                    title: "灯火",
                    scale: "远景",
                    cameraMove: "固定",
                    durationSec: 4,
                    visualPrompt: "灯火通明。",
                    dialogue: "",
                    speaker: "",
                    subtitle: "",
                    characters: [],
                  },
                ],
              },
            ],
          }),
          "测试",
        ),
      );
      saveDirectorProposalBaseline(store, ws, proposal);
      const applied = applyDirectorProposalToDb(store, { projectId: pid, episodeId: ep, proposal });
      expect(applied.ok, applied.message).toBe(true);
      const token = applied.undoToken!;

      // Simulate an older project DB record lacking snapshot or postApplyDigest
      store.withProjectDb(pid, (db) => {
        if (mode === "missing_snapshot") {
          db.run(`DELETE FROM director_undo_snapshots WHERE undo_token = ?`, token);
        } else {
          db.run(
            `UPDATE director_undo_snapshots SET snapshot_json = json_remove(snapshot_json, '$.postApplyDigest') WHERE undo_token = ?`,
            token,
          );
        }
      });

      // Author makes post-apply edits that MUST NEVER be overwritten
      store.updateShot({ projectId: pid, shotId: ws.shots[0]!.id, visualPrompt: "作者珍贵的后续精修画面" });
      const beforeAttempt = store.openProject(pid);

      // 1. Inspect detects legacy record and blocks live undo
      const statusBefore = inspectDirectorUndoStatus(store, pid, ep);
      expect(statusBefore.status).toBe(mode);
      expect(statusBefore.canUndo).toBe(false);
      expect(statusBefore.canMigrateToReadOnly).toBe(true);

      // 2. Direct undo attempt MUST refuse without mutating shots
      const refused = undoDirectorApplyInDb(store, { projectId: pid, undoToken: token });
      expect(refused.ok).toBe(false);
      expect(refused.legacyMissingSnapshot).toBe(true);
      expect(store.openProject(pid).shots).toEqual(beforeAttempt.shots);

      // 3. Safe migration creates read-only archive without touching current shots
      const migrated = migrateLegacyDirectorUndoToReadOnly(store, { projectId: pid, episodeId: ep, undoToken: token });
      expect(migrated.ok, migrated.message).toBe(true);
      expect(migrated.status.status).toBe("migrated_readonly");
      expect(migrated.status.canUndo).toBe(false);
      expect(migrated.status.canMigrateToReadOnly).toBe(false);
      expect(migrated.status.readonlyArchive?.shotCount).toBe(1);

      // 4. Reopen DB: read-only archive persists, shots untouched, undo still cleanly refused
      store.closeAll();
      const statusReopened = inspectDirectorUndoStatus(store, pid, ep);
      expect(statusReopened.status).toBe("migrated_readonly");
      expect(statusReopened.readonlyArchive?.undoToken).toBe(token);
      expect(store.openProject(pid).shots[0]!.visualPrompt).toBe("作者珍贵的后续精修画面");

      const refusedAfterMigration = undoDirectorApplyInDb(store, { projectId: pid, undoToken: token });
      expect(refusedAfterMigration.ok).toBe(false);
      expect(refusedAfterMigration.readOnlyArchive).toBe(true);
      expect(store.openProject(pid).shots[0]!.visualPrompt).toBe("作者珍贵的后续精修画面");
    } finally {
      store.closeAll();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
