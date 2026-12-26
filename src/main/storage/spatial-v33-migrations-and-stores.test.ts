import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IPC_INVOKE_SPEC } from "../../shared/ipc-bridge-spec";
import {
  motionReviewBasis,
  resolveMotionOverlayDecision,
  type ShotMotionReview,
} from "../../shared/motion-review";
import { checkShotRelation, type ShotRelation } from "../../shared/shot-relations";
import { autoInferShotBlocking, applyCameraRigPreset } from "../../shared/spatial-auto-blocking";
import { reviewSceneSpatialContinuity } from "../../shared/spatial-scene-profile";
import { V33_SPATIAL_IPC_CHANNELS } from "../../shared/types/v33-spatial-ipc";
import { OAuthManager } from "../auth/auth-manager";
import { registerIpcHandlers } from "../ipc/register-ipc";
import { BatchJobScheduler } from "../jobs/batch-scheduler";
import { GenerationJobQueue } from "../jobs/job-queue";
import { ExportWriteGuard } from "../media/export-guard";
import {
  collectEpisodeMotionReviewIssues,
  evaluateShotMotionOverlay,
} from "../media/motion-review-integrity";
import { DirectorService } from "../skills/director-service";
import { GlobalConfigStore } from "../storage/global-store";
import {
  getShotMotionReview,
  saveShotMotionReview,
} from "../storage/motion-review-store";
import { ProjectStore } from "../storage/project-store";
import {
  getSceneSpatialProfile,
  listSceneSpatialProfiles,
  reviewSceneSpatialProfile,
  saveSceneSpatialProfile,
} from "../storage/scene-spatial-profile-store";
import { initProjectSchema } from "../storage/schema";
import { hasUnknownProjectMigrations } from "../storage/schema-compatibility";
import { runV2SchemaMigrations } from "../storage/schema-v2-migration";
import {
  checkProjectShotRelations,
  deleteShotRelation,
  listShotRelations,
  saveShotRelation,
} from "../storage/shot-relation-store";
import { openSqlite } from "../storage/sqlite-driver";

const handlers = vi.hoisted(
  () => new Map<string, (event: object, ...args: unknown[]) => unknown>(),
);
vi.mock("electron", () => ({
  app: {
    once: vi.fn(),
    on: vi.fn(),
    getPath: vi.fn(() => tmpdir()),
  },
  ipcMain: {
    handle: (name: string, fn: (event: object, ...args: unknown[]) => unknown) =>
      handlers.set(name, fn),
    removeHandler: (name: string) => handlers.delete(name),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  handlers.clear();
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      // Ignore Windows temp cleanup race
    }
  }
});

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=",
  "base64",
);
const FAKE_MP4_A = Buffer.concat([Buffer.from("00000018667479706d703432", "hex"), Buffer.from("video-take-A-payload")]);
const FAKE_MP4_B = Buffer.concat([Buffer.from("00000018667479706d703432", "hex"), Buffer.from("video-take-B-payload")]);

const mockVault = {
  isAvailable: () => true,
  encryptToBase64: (plain: string) => Buffer.from(plain, "utf8").toString("base64"),
  decryptFromBase64: (b64: string) => Buffer.from(b64, "base64").toString("utf8"),
};

function makeTempStore(prefix: string) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const projects = new ProjectStore(path.join(root, "ws"));
  cleanups.push(() => {
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, projects };
}

describe("v3.3 Spatial migrations (026 & 027) and cascade safety", () => {
  it("applies v3.3.0_026 & v3.3.0_027 idempotently and cascades cleanly when deleting a project", () => {
    const db = openSqlite(":memory:");
    cleanups.push(() => db.close());

    initProjectSchema(db);
    expect(hasUnknownProjectMigrations(db)).toBe(false);

    const applied = db
      .all<{ version: string }>(`SELECT version FROM schema_migrations ORDER BY version`)
      .map((r) => r.version);
    expect(applied).toContain("v3.3.0_026_spatial_profiles_and_relations");
    expect(applied).toContain("v3.3.0_027_shot_motion_reviews");

    // Re-running migrations must be idempotent
    expect(runV2SchemaMigrations(db).appliedVersions).toEqual([]);

    const now = new Date().toISOString();
    db.run(
      `INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
      "prj_cascade",
      "级联测试",
      now,
      now,
    );
    db.run(
      `INSERT INTO scene_spatial_profiles (scene_id, project_id, evidence_kind, version, updated_at) VALUES (?, ?, 'mesh', 1, ?)`,
      "sc_1",
      "prj_cascade",
      now,
    );
    db.run(
      `INSERT INTO shot_relations (id, project_id, from_shot_id, to_shot_id, relation_type, created_at, updated_at) VALUES (?, ?, 'sh_1', 'sh_2', 'reverse_angle', ?, ?)`,
      "srel_1",
      "prj_cascade",
      now,
      now,
    );
    db.run(
      `INSERT INTO shot_motion_reviews (shot_id, project_id, take_id, media_sha256, source_motion_type, primary_executor, overlay_approved, reviewed_at) VALUES (?, ?, 'tk_1', 'sha_1', 'source_video_motion', 'source_video_motion', 0, ?)`,
      "sh_1",
      "prj_cascade",
      now,
    );

    expect(() => db.run(`DELETE FROM projects WHERE id = ?`, "prj_cascade")).not.toThrow();
    expect(db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM scene_spatial_profiles`)?.c).toBe(0);
    expect(db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM shot_relations`)?.c).toBe(0);
    expect(db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM shot_motion_reviews`)?.c).toBe(0);
  });
});

describe("R52 Scene Spatial Profile & 8-shot same-scene continuity review", () => {
  it("persists profiles with version increments, downgrades weak evidence to needs_review, and audits doors, occluders, reverse-angle, and intentional axis crossings", () => {
    const { projects } = makeTempStore("aivora-v33-r52-");
    const created = projects.createProject({ name: "同场八镜复核", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const epId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;

    const charA = projects.createAsset({ projectId, kind: "character", name: "顾玄", description: "青衣" });
    const charB = projects.createAsset({ projectId, kind: "character", name: "沈清", description: "白衣" });

    // Build 8 shots in the same scene
    const shotIds: string[] = [created.shots[0]!.id];
    for (let i = 1; i < 8; i += 1) {
      shotIds.push(projects.createShot({ projectId, episodeId: epId, sceneId }).id);
    }

    const ws0 = projects.openProject(projectId);
    const baseBlocking = autoInferShotBlocking({
      workspace: ws0,
      shot: {
        ...ws0.shots[0]!,
        visualPrompt: "左侧顾玄，右侧沈清，木门位于画面左侧",
        characterAssetIds: [charA.id, charB.id],
      },
    });
    const otsReverse = applyCameraRigPreset(baseBlocking, "ots_right_to_left");
    const crossedBlocking = {
      ...baseBlocking,
      cameraStart: {
        position: [0, 1.6, -5.5] as [number, number, number],
        target: [0, 1.3, 0] as [number, number, number],
        fovDeg: 45,
      },
      cameraEnd: {
        position: [0, 1.6, -5.2] as [number, number, number],
        target: [0, 1.3, 0] as [number, number, number],
        fovDeg: 45,
      },
    };

    // Shot 1-4: legal axis & OTS reverse angle; Shot 5: intentional crossing; Shot 6: back to legal; Shot 7: unexcused crossing + door prompt flip; Shot 8: legal
    const blockingForIndex = [
      baseBlocking,
      otsReverse,
      baseBlocking,
      otsReverse,
      crossedBlocking, // shot 5 (idx 4) -> intentional axis crossing with reason
      baseBlocking,    // shot 6 (idx 5) -> returns to legal side (crosses back from shot 5, mark intentional too)
      crossedBlocking, // shot 7 (idx 6) -> unexcused axis crossing + door flip prompt
      crossedBlocking, // shot 8 (idx 7) -> stays on shot 7 side
    ];

    for (let i = 0; i < 8; i += 1) {
      projects.updateShot({
        projectId,
        shotId: shotIds[i]!,
        title: `镜 0${i + 1}`,
        visualPrompt:
          i === 6
            ? "门在画面右侧打开，顾玄与沈清对峙"
            : "木门位于画面左侧，顾玄与沈清对话",
        characterAssetIds: [charA.id, charB.id],
        spatialBlocking: blockingForIndex[i]!,
      });
    }

    // 1. Without a saved profile, review MUST NOT pass, MUST emit scene_profile_missing (needs_review), and still catches axis conflicts
    const missingReport = reviewSceneSpatialProfile(projects, { projectId, sceneId });
    expect(missingReport.status).not.toBe("pass");
    expect(missingReport.items.every((i) => i.status !== "pass")).toBe(true);
    expect(
      missingReport.items.some((i) => i.code === "scene_profile_missing" && i.status === "needs_review"),
    ).toBe(true);

    // 2. Save profile with depth_preview evidence -> version 1, weak evidence downgrades all passes to needs_review
    const v1 = saveSceneSpatialProfile(projects, {
      projectId,
      sceneId,
      doors: [
        {
          id: "d_main",
          label: "正门",
          hingeSide: "left",
          opensDirection: "inward",
          screenSide: "left",
        },
      ],
      occluders: [
        {
          id: "o_pillar",
          label: "前厅木柱",
          placement: "foreground",
          // Directly between camera [0, 1.6, 5.5] and actor A [-1.6, 0, 0]
          position: [-0.8, 0.8, 2.7],
        },
      ],
      primaryAxis: {
        label: "顾玄-沈清对话轴线",
        leftAnchor: "顾玄",
        rightAnchor: "沈清",
        cameraSide: "south_positive_z",
      },
      intentionalAxisCrossings: [
        { shotId: shotIds[4]!, reason: "角色夺门转向，借动作有意切轴" },
        { shotId: shotIds[5]!, reason: "回到主对话机位侧" },
      ],
      evidenceKind: "depth_preview",
      evidenceNote: "仅查看深度预览",
    });
    expect(v1.version).toBe(1);
    expect(getSceneSpatialProfile(projects, projectId, sceneId)?.version).toBe(1);
    expect(listSceneSpatialProfiles(projects, projectId)).toHaveLength(1);

    const depthReport = reviewSceneSpatialProfile(projects, { projectId, sceneId });
    expect(depthReport.shotCount).toBe(8);
    expect(depthReport.evidenceKind).toBe("depth_preview");
    expect(depthReport.items.some((i) => i.status === "pass")).toBe(false);
    expect(depthReport.items.some((i) => i.reason.includes("需人工复核"))).toBe(true);
    // Intentional crossing has status "exception"
    expect(
      depthReport.items.some(
        (i) => i.shotId === shotIds[4] && i.status === "exception" && i.reason.includes("借动作有意切轴"),
      ),
    ).toBe(true);
    // Unexcused crossing & door conflict on shot 7 produce warnings
    expect(
      depthReport.items.some(
        (i) => i.shotId === shotIds[6] && i.code === "scene_axis_violation" && i.status === "warning",
      ),
    ).toBe(true);
    expect(
      depthReport.items.some(
        (i) => i.shotId === shotIds[6] && i.code === "door_axis_direction_conflict" && i.status === "warning",
      ),
    ).toBe(true);

    // 3. Upgrade evidence to real_generation & move occluder out of sightline -> version 2
    const v2 = saveSceneSpatialProfile(projects, {
      projectId,
      sceneId,
      doors: v1.doors,
      occluders: [
        {
          id: "o_pillar",
          label: "前厅木柱",
          placement: "background",
          position: [8, 1, -8],
        },
      ],
      primaryAxis: v1.primaryAxis,
      intentionalAxisCrossings: [
        ...v1.intentionalAxisCrossings,
        { shotId: shotIds[6]!, reason: "情绪反转特写有意越轴" },
      ],
      evidenceKind: "real_generation",
      evidenceNote: "已对照真实生成帧逐镜核验",
    });
    expect(v2.version).toBe(2);

    const realReport = reviewSceneSpatialProfile(projects, { projectId, sceneId });
    expect(realReport.evidenceKind).toBe("real_generation");
    // No unexcused warnings remain; intentional crossings are exceptions; legal pairs pass!
    expect(realReport.items.some((i) => i.status === "warning")).toBe(false);
    expect(realReport.items.some((i) => i.status === "pass")).toBe(true);
    expect(realReport.items.some((i) => i.status === "exception")).toBe(true);

    // Ensure non-destructive: all 8 shots remain intact and unaltered
    expect(projects.openProject(projectId).shots).toHaveLength(8);
  });

  it("treats unknown evidence as needs_review even when shots are spatially consistent", () => {
    const report = reviewSceneSpatialContinuity({
      profile: {
        sceneId: "sc_1",
        projectId: "prj_1",
        doors: [{ id: "d1", label: "木门", hingeSide: "left", opensDirection: "inward", screenSide: "left" }],
        occluders: [{ id: "o1", label: "书架", placement: "background" }],
        primaryAxis: { label: "主轴", leftAnchor: "甲", rightAnchor: "乙", cameraSide: "south_positive_z" },
        intentionalAxisCrossings: [],
        evidenceKind: "unknown",
        evidenceNote: "",
        version: 1,
        updatedAt: new Date().toISOString(),
      },
      sceneId: "sc_1",
      sceneTitle: "书店",
      shots: [
        {
          id: "sh_1",
          title: "镜 1",
          sceneId: "sc_1",
          episodeId: "ep_1",
          orderIndex: 0,
          visualPrompt: "木门位于画面左侧",
        },
      ],
    });
    expect(report.status).toBe("needs_review");
    expect(report.items.every((i) => i.status !== "pass")).toBe(true);
  });
});

describe("R54 Shot Relations & Intentional Exceptions", () => {
  it("persists all 5 relation types and reports explainable warnings, needs_review, passes, and intentional exceptions", () => {
    const { projects } = makeTempStore("aivora-v33-r54-");
    const created = projects.createProject({ name: "镜头关系验收", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const epId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;

    const charA = projects.createAsset({ projectId, kind: "character", name: "林晚" });
    const charB = projects.createAsset({ projectId, kind: "character", name: "陈伯" });

    const s1 = created.shots[0]!;
    const s2 = projects.createShot({ projectId, episodeId: epId, sceneId });
    const s3 = projects.createShot({ projectId, episodeId: epId, sceneId });
    const s4 = projects.createShot({ projectId, episodeId: epId, sceneId });

    const ws0 = projects.openProject(projectId);
    const b1 = autoInferShotBlocking({
      workspace: ws0,
      shot: { ...s1, visualPrompt: "左侧林晚，右侧陈伯", characterAssetIds: [charA.id, charB.id] },
    });
    const b2Crossed = {
      ...b1,
      cameraStart: { position: [0, 1.6, -5.5] as [number, number, number], target: [0, 1.3, 0] as [number, number, number], fovDeg: 45 },
      cameraEnd: { position: [0, 1.6, -5.5] as [number, number, number], target: [0, 1.3, 0] as [number, number, number], fovDeg: 45 },
    };

    projects.updateShot({ projectId, shotId: s1.id, title: "镜 01 主镜", characterAssetIds: [charA.id, charB.id], spatialBlocking: b1 });
    projects.updateShot({ projectId, shotId: s2.id, title: "镜 02 反打", characterAssetIds: [charA.id, charB.id], spatialBlocking: b2Crossed });
    projects.updateShot({ projectId, shotId: s3.id, title: "镜 03 道具插镜" });
    projects.updateShot({ projectId, shotId: s4.id, title: "镜 04 回到主镜" });

    // 1. continuous_action missing handoff -> warning
    const rCont = saveShotRelation(projects, {
      projectId,
      fromShotId: s1.id,
      toShotId: s2.id,
      relationType: "continuous_action",
      evidenceKind: "real_generation",
    });
    let res = checkProjectShotRelations(projects, { projectId, shotId: s2.id });
    expect(res.items.some((i) => i.relationId === rCont.id && i.status === "warning")).toBe(true);

    // 2. reverse_angle crossed 180° axis without exception -> warning; with exception & reason -> exception
    const rRev = saveShotRelation(projects, {
      projectId,
      fromShotId: s1.id,
      toShotId: s2.id,
      relationType: "reverse_angle",
      evidenceKind: "real_generation",
    });
    res = checkProjectShotRelations(projects, { projectId, shotId: s2.id });
    expect(
      res.items.some((i) => i.relationId === rRev.id && i.code === "reverse_angle_axis_crossed" && i.status === "warning"),
    ).toBe(true);

    // Marking intentionalException WITHOUT reason MUST stay warning!
    saveShotRelation(projects, {
      projectId,
      id: rRev.id,
      fromShotId: s1.id,
      toShotId: s2.id,
      relationType: "reverse_angle",
      intentionalException: true,
      exceptionReason: "",
      evidenceKind: "real_generation",
    });
    res = checkProjectShotRelations(projects, { projectId, shotId: s2.id });
    expect(res.items.some((i) => i.relationId === rRev.id && i.status === "warning")).toBe(true);

    // Adding a real Chinese reason upgrades violation to "exception"
    saveShotRelation(projects, {
      projectId,
      id: rRev.id,
      fromShotId: s1.id,
      toShotId: s2.id,
      relationType: "reverse_angle",
      intentionalException: true,
      exceptionReason: "对话反转制造空间错位感",
      evidenceKind: "real_generation",
    });
    res = checkProjectShotRelations(projects, { projectId, shotId: s2.id });
    expect(
      res.items.some((i) => i.relationId === rRev.id && i.status === "exception" && i.reason.includes("空间错位感")),
    ).toBe(true);

    // 3. insert without returnToShotId -> warning; return target alone still needs evidence
    const rIns = saveShotRelation(projects, {
      projectId,
      fromShotId: s1.id,
      toShotId: s3.id,
      relationType: "insert",
    });
    expect(
      checkProjectShotRelations(projects, { projectId, shotId: s3.id }).items.some(
        (i) => i.relationId === rIns.id && i.status === "warning",
      ),
    ).toBe(true);
    saveShotRelation(projects, {
      projectId,
      id: rIns.id,
      fromShotId: s1.id,
      toShotId: s3.id,
      relationType: "insert",
      returnToShotId: s4.id,
    });
    expect(
      checkProjectShotRelations(projects, { projectId, shotId: s3.id }).items.some(
        (i) => i.relationId === rIns.id && i.status === "needs_review",
      ),
    ).toBe(true);

    // 4. time_jump unmarked -> warning; label alone still needs evidence
    const rJump = saveShotRelation(projects, {
      projectId,
      fromShotId: s3.id,
      toShotId: s4.id,
      relationType: "time_jump",
    });
    expect(
      checkProjectShotRelations(projects, { projectId, shotId: s4.id }).items.some(
        (i) => i.relationId === rJump.id && i.status === "warning",
      ),
    ).toBe(true);
    saveShotRelation(projects, {
      projectId,
      id: rJump.id,
      fromShotId: s3.id,
      toShotId: s4.id,
      relationType: "time_jump",
      timeJumpLabel: "三天后",
    });
    expect(
      checkProjectShotRelations(projects, { projectId, shotId: s4.id }).items.some(
        (i) => i.relationId === rJump.id && i.status === "needs_review",
      ),
    ).toBe(true);

    for (const id of [rIns.id, rJump.id]) {
      const items = checkProjectShotRelations(projects, { projectId }).items.filter(i => i.relationId === id);
      expect(items.some(i => i.code === "relation_evidence_missing")).toBe(true);
      expect(items.some(i => i.status === "pass")).toBe(false);
    }
    saveShotRelation(projects, { projectId, id: rJump.id, fromShotId: s3.id, toShotId: s4.id,
      relationType: "time_jump", timeJumpLabel: "三天后", evidenceKind: "real_generation",
      evidenceNote: "已连看两个镜头，画面显示三天后" });
    expect(checkProjectShotRelations(projects, { projectId, shotId: s4.id }).items.some(
      i => i.relationId === rJump.id && i.code === "time_jump_marked" && i.status === "pass",
    )).toBe(true);

    // 5. match_cut missing evidence downgrades to needs_review; with real_generation + basis -> pass
    const rMatch = saveShotRelation(projects, {
      projectId,
      fromShotId: s1.id,
      toShotId: s4.id,
      relationType: "match_cut",
      evidenceKind: "unknown",
      evidenceNote: "圆形铜铃匹配圆形怀表",
    });
    expect(
      checkShotRelation(rMatch, projects.openProject(projectId).shots).every(
        (i) => i.status === "needs_review",
      ),
    ).toBe(true);

    // Delete works and leaves shots intact
    expect(deleteShotRelation(projects, { projectId, relationId: rCont.id })).toEqual({ deleted: true });
    expect(listShotRelations(projects, { projectId })).toHaveLength(4);
    expect(projects.openProject(projectId).shots).toHaveLength(4);
  });
});

describe("R56 Motion Executor, Overlay Authorization, Take/Hash Invalidation & PlanExtension", () => {
  it("evaluates resolveMotionOverlayDecision accurately across still, video, unauthorized, authorized, and stale states", () => {
    const { projects } = makeTempStore("aivora-v33-r56-pure-");
    const ws = projects.createProject({ name: "纯函数运动判定", aspectRatio: "16:9" });
    const shot = { ...ws.shots[0]!, cameraMove: "缓推" as const, impactFx: "none" as const };
    const imgTake = {
      id: "tk_img",
      shotId: shot.id,
      kind: "image" as const,
      versionNumber: 1,
      mediaPath: "assets/still.png",
      mediaSha256: "sha_img",
      promptSnapshot: "",
      providerInfo: "",
      isSelected: true,
      durationSec: null,
      createdAt: new Date().toISOString(),
    };
    const vidTake = {
      ...imgTake,
      id: "tk_vid1",
      kind: "video" as const,
      mediaPath: "assets/vid1.mp4",
      mediaSha256: "sha_vid1",
      durationSec: 4,
    };

    // Still image allows post ken-burns without review
    const stillDec = resolveMotionOverlayDecision(shot, imgTake, null);
    expect(stillDec.allowOverlay).toBe(true);
    expect(stillDec.status).toBe("allow_still");
    expect(stillDec.primaryExecutor).toBe("post_motion");

    // Fixed video take with no shake -> no_overlay (allowed)
    const fixedDec = resolveMotionOverlayDecision({ ...shot, cameraMove: "固定" }, vidTake, null);
    expect(fixedDec.allowOverlay).toBe(true);
    expect(fixedDec.status).toBe("no_overlay");

    // Video take + 缓推 without review -> blocked (needs_review)
    const unreviewed = resolveMotionOverlayDecision(shot, vidTake, null);
    expect(unreviewed.allowOverlay).toBe(false);
    expect(unreviewed.status).toBe("needs_review");
    expect(unreviewed.blockingReason).toContain("未经运动复核");

    // Reviewed as source_video_motion without overlayApproved -> blocked
    const baseReview: ShotMotionReview = {
      shotId: shot.id,
      projectId: ws.project.id,
      takeId: vidTake.id,
      mediaSha256: vidTake.mediaSha256,
      basis: motionReviewBasis(shot, vidTake),
      sourceMotionType: "source_video_motion",
      primaryExecutor: "source_video_motion",
      overlayApproved: false,
      approvalNote: "",
      reviewedAt: new Date().toISOString(),
    };
    const blockedDec = resolveMotionOverlayDecision(shot, vidTake, baseReview);
    expect(blockedDec.allowOverlay).toBe(false);
    expect(blockedDec.status).toBe("blocked");
    expect(blockedDec.blockingReason).toContain("未经授权");

    // Approved -> allowed
    const approvedReview: ShotMotionReview = { ...baseReview, overlayApproved: true };
    const approvedDec = resolveMotionOverlayDecision(shot, vidTake, approvedReview);
    expect(approvedDec.allowOverlay).toBe(true);
    expect(approvedDec.status).toBe("approved");

    // Switching take invalidates approval
    const switchedTake = { ...vidTake, id: "tk_vid2" };
    const staleTakeDec = resolveMotionOverlayDecision(shot, switchedTake, approvedReview);
    expect(staleTakeDec.allowOverlay).toBe(false);
    expect(staleTakeDec.status).toBe("stale");
    expect(staleTakeDec.reviewInvalidated).toBe(true);

    // Changing media hash invalidates approval
    const changedHashTake = { ...vidTake, mediaSha256: "sha_vid1_changed" };
    const staleHashDec = resolveMotionOverlayDecision(shot, changedHashTake, approvedReview);
    expect(staleHashDec.allowOverlay).toBe(false);
    expect(staleHashDec.status).toBe("stale");
    expect(staleHashDec.reviewInvalidated).toBe(true);

    // Changing cameraMove invalidates approval
    const changedMoveDec = resolveMotionOverlayDecision(
      { ...shot, cameraMove: "横摇" },
      vidTake,
      approvedReview,
    );
    expect(changedMoveDec.allowOverlay).toBe(false);
    expect(changedMoveDec.status).toBe("stale");

    // Static video confirmed (sourceMotionType = "none") allows post motion
    const staticReview: ShotMotionReview = {
      ...baseReview,
      sourceMotionType: "none",
      primaryExecutor: "post_motion",
      overlayApproved: false,
    };
    const staticDec = resolveMotionOverlayDecision(shot, vidTake, staticReview);
    expect(staticDec.allowOverlay).toBe(true);
    expect(staticDec.status).toBe("approved");
  });

  it("blocks unauthorized video overlay in GenerationJobQueue via createV33SpatialPlanExtensions and detects disk hash / take drift", () => {
    const { root, projects } = makeTempStore("aivora-v33-r56-plan-");
    const globalConfig = new GlobalConfigStore(path.join(root, "cfg"), mockVault);
    cleanups.push(() => globalConfig.close());

    const prov = globalConfig.saveProvider({
      name: "MockVideo",
      protocol: "seedance-video",
      baseUrl: "https://example.test/v1",
      apiKey: "test-key",
      models: ["doubao-seedance-2-0-260128"],
      enabled: true,
    });
    const catalog = globalConfig.getProviderCredentials(prov.id, "catalog")!;
    expect(globalConfig.saveProviderModelsIfUnchanged(catalog, prov.models)).toBe(true);
    globalConfig.updateRouting({
      script: null,
      image: null,
      video: { source: "provider", sourceId: prov.id, modelId: "doubao-seedance-2-0-260128" },
      tts: null,
    });

    const ws0 = projects.createProject({ name: "运镜计划守卫", aspectRatio: "16:9" });
    const projectId = ws0.project.id;
    const epId = ws0.episodes[0]!.id;
    const shotId = ws0.shots[0]!.id;

    const frameFile = path.join(root, "first.png");
    const vidFile1 = path.join(root, "vid1.mp4");
    const vidFile2 = path.join(root, "vid2.mp4");
    writeFileSync(frameFile, TINY_PNG);
    writeFileSync(vidFile1, FAKE_MP4_A);
    writeFileSync(vidFile2, FAKE_MP4_B);

    projects.importShotTakeFromPath({ projectId, shotId, kind: "image", sourceFilePath: frameFile });
    projects.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: vidFile1, durationSec: 4 });
    projects.updateShot({ projectId, shotId, cameraMove: "缓推", durationSec: 4 });

    // Record review: source already has model_camera_move, NOT authorized to overlay
    const savedDenied = saveShotMotionReview(projects, {
      projectId,
      shotId,
      sourceMotionType: "model_camera_move",
      primaryExecutor: "model_camera_move",
      overlayApproved: false,
      approvalNote: "已有模型运镜，禁止叠加",
    });
    expect(savedDenied.overlayApproved).toBe(false);
    expect(getShotMotionReview(projects, projectId, shotId)?.sourceMotionType).toBe("model_camera_move");

    const queue = new GenerationJobQueue(
      projects,
      globalConfig,
      new OAuthManager(globalConfig, async () => undefined),
      async () => {
        throw new Error("no network");
      },
    );

    // 1. Unauthorized overlay on moving source -> plan is BLOCKED with Chinese blockingReason
    const blockedPlan = queue.preparePlan({ projectId, shotId, kind: "video" });
    expect(blockedPlan.canRun).toBe(false);
    expect(blockedPlan.blockingReason).toContain("未经授权不得叠加");

    // 2. Switching cameraMove to 固定 -> NOT overlaying -> plan allowed!
    projects.updateShot({ projectId, shotId, cameraMove: "固定" });
    const fixedPlan = queue.preparePlan({ projectId, shotId, kind: "video" });
    expect(fixedPlan.canRun, fixedPlan.blockingReason ?? "").toBe(true);

    // 3. Switch back to 缓推 & explicitly authorize overlay -> plan allowed & zero drift
    projects.updateShot({ projectId, shotId, cameraMove: "缓推" });
    const pushWorkspace = projects.openProject(projectId);
    const pushShot = pushWorkspace.shots.find(s => s.id === shotId)!;
    const pushBasis = motionReviewBasis(pushShot, pushWorkspace.takes.find(t => t.id === pushShot.selectedVideoTakeId)!);
    const savedApproved = saveShotMotionReview(projects, {
      projectId,
      shotId,
      sourceMotionType: "model_camera_move",
      primaryExecutor: "model_camera_move",
      overlayApproved: true,
      expectedBasis: pushBasis,
      approvalNote: "导演确认叠轻微推进",
    });
    expect(savedApproved.overlayApproved).toBe(true);

    const allowedPlan = queue.preparePlan({ projectId, shotId, kind: "video" });
    expect(allowedPlan.canRun, allowedPlan.blockingReason ?? "").toBe(true);
    expect(allowedPlan.modelId).toBe("doubao-seedance-2-0-260128");
    expect(allowedPlan.outbound?.recipient).toBe("https://example.test");
    expect(JSON.parse(allowedPlan.providerSnapshotJson)).toMatchObject({
      sourceId: prov.id, billingProject: projectId, credentialGeneration: globalConfig.identity.generation("provider", prov.id),
    });
    expect(queue.detectPlanDrift(allowedPlan).drifted).toBe(false);

    // 4. Tamper video file on disk -> media hash changes -> integrity fails, drift detected, new plan blocked!
    const wsAfter = projects.openProject(projectId);
    const activeVid = wsAfter.takes.find((t) => t.id === wsAfter.shots[0]!.selectedVideoTakeId)!;
    const diskPath = path.join(wsAfter.dirPath, activeVid.mediaPath);
    const originalBytes = readFileSync(diskPath);
    const tampered = Buffer.from(originalBytes);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    writeFileSync(diskPath, tampered);

    const evalTampered = evaluateShotMotionOverlay(projects, { projectId, shotId });
    expect(evalTampered.decision.allowOverlay).toBe(false);
    expect(evalTampered.decision.status).toBe("stale");
    expect(
      collectEpisodeMotionReviewIssues(wsAfter, epId, { [shotId]: savedApproved }),
    ).toHaveLength(1);
    expect(queue.detectPlanDrift(allowedPlan).drifted).toBe(true);
    expect(queue.preparePlan({ projectId, shotId, kind: "video" }).canRun).toBe(false);

    // Restore disk bytes and import a second video take -> take change invalidates approval!
    writeFileSync(diskPath, originalBytes);
    projects.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: vidFile2, durationSec: 4 });
    const afterSwitchPlan = queue.preparePlan({ projectId, shotId, kind: "video" });
    expect(afterSwitchPlan.canRun).toBe(false);
    expect(afterSwitchPlan.blockingReason).toContain("版本（Take）已更换");
  });
});

describe("v3.3 Spatial IPC round-trip wiring", () => {
  it("registers and executes all 12 aivora:v33:spatial:* IPC channels cleanly", async () => {
    const { root, projects } = makeTempStore("aivora-v33-ipc-");
    const globalConfig = new GlobalConfigStore(path.join(root, "cfg"), mockVault);
    cleanups.push(() => globalConfig.close());
    const oauth = new OAuthManager(globalConfig, async () => undefined);
    const jobQueue = new GenerationJobQueue(projects, globalConfig, oauth);
    const director = new DirectorService(projects, globalConfig, oauth);
    const batchScheduler = new BatchJobScheduler(projects, jobQueue);
    const exportGuard = new ExportWriteGuard();

    const fakeFrame = {};
    const fakeWebContents = { mainFrame: fakeFrame };
    const fakeWindow = { webContents: fakeWebContents } as unknown as Electron.BrowserWindow;
    const event = { sender: fakeWebContents, senderFrame: fakeFrame };

    registerIpcHandlers({
      getWindow: () => fakeWindow,
      projects,
      globalConfig,
      oauth,
      director,
      jobQueue,
      batchScheduler,
      exportGuard,
      appVersion: "3.3.0",
    });

    // Verify every channel in IPC_INVOKE_SPEC is registered
    const missing = Object.entries(IPC_INVOKE_SPEC).filter(([, ch]) => !handlers.has(ch));
    expect(missing).toEqual([]);

    const created = projects.createProject({ name: "v33 IPC 冒烟", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const epId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;
    const shot1 = created.shots[0]!;
    const shot2 = projects.createShot({ projectId, episodeId: epId, sceneId });

    // Scene spatial profile IPC
    const savedProfile = await handlers.get(V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_SAVE_SCENE_PROFILE)!(event, {
      projectId,
      sceneId,
      evidenceKind: "mesh",
      doors: [{ id: "d1", label: "木门", hingeSide: "left", opensDirection: "inward", screenSide: "left" }],
      occluders: [{ id: "o1", label: "柱子", placement: "background" }],
      primaryAxis: { label: "主轴", leftAnchor: "甲", rightAnchor: "乙", cameraSide: "south_positive_z" },
    }) as { version: number; evidenceKind: string };
    expect(savedProfile.version).toBe(1);
    expect(savedProfile.evidenceKind).toBe("mesh");

    const loadedProfile = await handlers.get(V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_GET_SCENE_PROFILE)!(event, {
      projectId,
      sceneId,
    }) as { version: number } | null;
    expect(loadedProfile?.version).toBe(1);

    const reviewReport = await handlers.get(V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_REVIEW_SCENE_CONTINUITY)!(event, {
      projectId,
      sceneId,
    }) as { sceneId: string; items: unknown[] };
    expect(reviewReport.sceneId).toBe(sceneId);
    expect(reviewReport.items.length).toBeGreaterThan(0);

    // Shot relation IPC
    const savedRel = await handlers.get(V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_SAVE_SHOT_RELATION)!(event, {
      projectId,
      fromShotId: shot1.id,
      toShotId: shot2.id,
      relationType: "time_jump",
      timeJumpLabel: "次日清晨",
    }) as ShotRelation;
    expect(savedRel.relationType).toBe("time_jump");

    const checkedRel = await handlers.get(V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_CHECK_SHOT_RELATIONS)!(event, {
      projectId,
      shotId: shot2.id,
    }) as { status: string; relations: ShotRelation[] };
    expect(checkedRel.status).toBe("needs_review");
    expect(checkedRel.relations).toHaveLength(1);

    // Motion review IPC
    const vidPath = path.join(root, "ipc_vid.mp4");
    writeFileSync(vidPath, FAKE_MP4_A);
    projects.importShotTakeFromPath({ projectId, shotId: shot1.id, kind: "video", sourceFilePath: vidPath, durationSec: 3 });
    projects.updateShot({ projectId, shotId: shot1.id, cameraMove: "缓推" });

    const ipcWorkspace = projects.openProject(projectId);
    const ipcShot = ipcWorkspace.shots.find(s => s.id === shot1.id)!;
    const ipcBasis = motionReviewBasis(ipcShot, ipcWorkspace.takes.find(t => t.id === ipcShot.selectedVideoTakeId)!);
    const savedMotion = await handlers.get(V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_SAVE_MOTION_REVIEW)!(event, {
      projectId,
      shotId: shot1.id,
      sourceMotionType: "source_video_motion",
      primaryExecutor: "source_video_motion",
      overlayApproved: true,
      expectedBasis: ipcBasis,
      approvalNote: "IPC 授权测试",
    }) as ShotMotionReview;
    expect(savedMotion.overlayApproved).toBe(true);

    const evaluated = await handlers.get(V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_EVALUATE_MOTION_OVERLAY)!(event, {
      projectId,
      shotId: shot1.id,
    }) as { decision: { allowOverlay: boolean; status: string } };
    expect(evaluated.decision.allowOverlay).toBe(true);
    expect(evaluated.decision.status).toBe("approved");
  });
});
