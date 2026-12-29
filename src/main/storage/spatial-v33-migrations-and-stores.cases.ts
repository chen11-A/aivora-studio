import { describe, expect, it } from "vitest";
import { checkShotRelation } from "../../shared/shot-relations";
import { autoInferShotBlocking, applyCameraRigPreset } from "../../shared/spatial-auto-blocking";
import { reviewSceneSpatialContinuity } from "../../shared/spatial-scene-profile";
import type { ProjectStore } from "./project-store";
import {
  getSceneSpatialProfile,
  listSceneSpatialProfiles,
  reviewSceneSpatialProfile,
  saveSceneSpatialProfile,
} from "../storage/scene-spatial-profile-store";
import {
  checkProjectShotRelations,
  deleteShotRelation,
  listShotRelations,
  saveShotRelation,
} from "../storage/shot-relation-store";

export function registerSceneAndRelationCases(
  makeTempStore: (prefix: string) => { root: string; projects: ProjectStore },
) {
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
}
