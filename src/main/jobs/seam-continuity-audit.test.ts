import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditEpisodeSeamsContinuity,
  auditShotSeamContinuity,
  buildSeamVisualReviewUpdate,
} from "../../shared/seam-continuity-audit";
import type { DirectorProposal } from "../../shared/types/jobs";
import { resolveShotContinuityPlan } from "../../shared/shot-seam-helpers";
import { applyDirectorProposalToDb } from "../skills/director-apply";
import { stampDirectorProposalSnapshot } from "../skills/proposal-snapshot";
import { ProjectStore } from "../storage/project-store";
import { insertRunningJobRow, recordSuccessfulTakeInDb } from "./job-persistence";

const tempDirs: string[] = [];
const openStores: ProjectStore[] = [];

afterEach(() => {
  while (openStores.length > 0) openStores.pop()!.closeAll();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function setupContinuityWorkspace() {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-seam-audit-"));
  tempDirs.push(dir);
  const projects = new ProjectStore(dir);
  openStores.push(projects);
  const created = projects.createProject({ name: "接缝核验测试", aspectRatio: "16:9", stylePreset: "悬疑" });
  const epId = created.episodes[0]!.id;
  projects.updateEpisode({
    projectId: created.project.id,
    episodeId: epId,
    scriptText: "露天码头夜风刺骨，林晚手持未亮的铁灯笼，把铜钥匙交给沈叔，沈叔收好钥匙目送渡船离岸。",
  });

  const dummyPng = path.join(dir, "ref.png");
  writeFileSync(dummyPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const lin = projects.createAsset({ projectId: created.project.id, kind: "character", name: "林晚", description: "女主" });
  projects.importAssetImageFromPath({ projectId: created.project.id, assetId: lin.id, sourceFilePath: dummyPng });
  const shen = projects.createAsset({ projectId: created.project.id, kind: "character", name: "沈叔", description: "老船夫" });
  projects.importAssetImageFromPath({ projectId: created.project.id, assetId: shen.id, sourceFilePath: dummyPng });
  const dock = projects.createAsset({ projectId: created.project.id, kind: "scene", name: "露天码头", description: "木栈桥夜风" });
  projects.importAssetImageFromPath({ projectId: created.project.id, assetId: dock.id, sourceFilePath: dummyPng });
  const canopy = projects.createAsset({ projectId: created.project.id, kind: "scene", name: "雨棚", description: "岸边旧雨棚" });
  projects.importAssetImageFromPath({ projectId: created.project.id, assetId: canopy.id, sourceFilePath: dummyPng });
  const key = projects.createAsset({ projectId: created.project.id, kind: "prop", name: "钥匙", description: "黄铜钥匙" });
  projects.importAssetImageFromPath({ projectId: created.project.id, assetId: key.id, sourceFilePath: dummyPng });

  const proposal: DirectorProposal = {
    proposalId: "prop_seam_test",
    targetProjectId: created.project.id,
    targetEpisodeId: epId,
    targetEpisodeTitle: "第 1 集",
    sourceMode: "ai",
    providerSummary: "test",
    assets: [],
    scenes: [
      {
        title: "第一场 · 露天码头",
        summary: "码头交接钥匙",
        locationName: "露天码头",
        locationZoneId: "zone_open_dock",
        locationZoneLabel: "露天码头",
        sceneReferenceAssetIds: [dock.id, canopy.id],
        shots: [
          {
            title: "镜 01 · 码头递钥匙",
            scale: "中景",
            cameraMove: "缓推",
            durationSec: 4,
            visualPrompt: "露天码头夜色下林晚将钥匙递向沈叔",
            dialogue: "",
            speaker: "",
            subtitle: "",
            characters: ["林晚", "沈叔"],
            sourceExcerpt: "林晚手持未亮的铁灯笼，把铜钥匙交给沈叔",
            continuityIn: {
              locationZoneId: "zone_open_dock",
              locationZoneLabel: "露天码头",
              sceneAssetId: dock.id,
              excludedZoneLabels: ["雨棚"],
              propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right" }],
              lights: [{ fixture: "铁灯笼", state: "unlit" }],
            },
            continuityOut: {
              locationZoneId: "zone_open_dock",
              locationZoneLabel: "露天码头",
              sceneAssetId: dock.id,
              excludedZoneLabels: ["雨棚"],
              propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "left" }],
              lights: [{ fixture: "铁灯笼", state: "unlit" }],
            },
            allowedChanges: [
              {
                kind: "prop_transfer",
                propName: "钥匙",
                fromHolder: "林晚",
                toHolder: "沈叔",
                summary: "林晚将钥匙交到沈叔左手",
                storyJustification: "临别托付渡船库房钥匙",
              },
            ],
          },
          {
            title: "镜 02 · 沈叔持钥匙目送",
            scale: "近景",
            cameraMove: "固定",
            durationSec: 4,
            visualPrompt: "沈叔站在露天码头手持铜钥匙，未点亮的铁灯笼挂在木柱旁",
            dialogue: "",
            speaker: "",
            subtitle: "",
            characters: ["沈叔"],
            sourceExcerpt: "沈叔收好钥匙目送渡船离岸",
            continuityIn: {
              locationZoneId: "zone_open_dock",
              locationZoneLabel: "露天码头",
              sceneAssetId: dock.id,
              excludedZoneLabels: ["雨棚"],
              propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "left" }],
              lights: [{ fixture: "铁灯笼", state: "unlit" }],
            },
            continuityOut: {
              locationZoneId: "zone_open_dock",
              locationZoneLabel: "露天码头",
              sceneAssetId: dock.id,
              excludedZoneLabels: ["雨棚"],
              propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "left" }],
              lights: [{ fixture: "铁灯笼", state: "unlit" }],
            },
          },
        ],
      },
    ],
  };

  const wsBeforeApply = projects.openProject(created.project.id);
  const stamped = stampDirectorProposalSnapshot(wsBeforeApply, epId, proposal);
  const applied = applyDirectorProposalToDb(projects, { projectId: created.project.id, episodeId: epId, proposal: stamped });
  expect(applied.ok).toBe(true);
  const ws = projects.openProject(created.project.id);
  const shots = ws.shots.filter((s) => s.episodeId === epId).sort((a, b) => a.orderIndex - b.orderIndex);
  const shot1 = shots[0]!;
  const shot2 = shots[1]!;

  const v1A = recordSuccessfulTakeInDb(projects, {
    projectId: created.project.id,
    shotId: shot1.id,
    kind: "video",
    media: { mediaPath: "assets/v1-a.mp4", mediaSha256: "sha_a1" },
    promptSnapshot: "p1",
    providerInfo: "flow",
    durationSec: 4,
  });
  projects.selectTake({ projectId: created.project.id, shotId: shot1.id, takeId: v1A.takeId, kind: "video" });

  const v1B = recordSuccessfulTakeInDb(projects, {
    projectId: created.project.id,
    shotId: shot2.id,
    kind: "video",
    media: { mediaPath: "assets/v1-b.mp4", mediaSha256: "sha_b1" },
    promptSnapshot: "p2",
    providerInfo: "flow",
    durationSec: 4,
  });
  projects.selectTake({ projectId: created.project.id, shotId: shot2.id, takeId: v1B.takeId, kind: "video" });

  projects.updateShot({
    projectId: created.project.id,
    shotId: shot1.id,
    seamTransitionType: "tail_match",
  });
  const latestShot2 = projects.openProject(created.project.id).shots.find((s) => s.id === shot2.id)!;
  projects.updateShot({
    projectId: created.project.id,
    shotId: shot2.id,
    propAssetIds: [key.id],
    performanceSheet: {
      ...latestShot2.performanceSheet!,
      upstreamSeam: {
        sourceShotId: shot1.id,
        sourceTakeId: v1A.takeId,
        sourceTakeVersion: 1,
        sourceTrimInSec: 0,
        sourceTrimOutSec: 4,
        status: "aligned",
      },
    },
  });

  insertRunningJobRow(projects, {
    jobId: "job_shot2",
    projectId: created.project.id,
    shotId: shot2.id,
    kind: "video",
    idempotencyKey: "k_shot2",
    inputSha256: "in_shot2",
    providerSnapshotJson: JSON.stringify({
      source: "provider",
      sourceId: "p1",
      providerLabel: "Seedance",
      protocol: "seedance-video",
      baseUrl: "https://example.test",
      modelId: "seedance",
      requestSnapshot: {
        referenceItems: [
          { assetId: dock.id, role: "scene", label: "露天码头", mediaPath: "dock.png", mediaSha256: "d1", mime: "image/png" },
          { assetId: shen.id, role: "character", label: "沈叔", mediaPath: "shen.png", mediaSha256: "s1", mime: "image/png" },
          { assetId: key.id, role: "prop", label: "钥匙", mediaPath: "key.png", mediaSha256: "k1", mime: "image/png" },
        ],
        sentReferenceItems: [
          { assetId: dock.id, role: "scene", label: "露天码头", mediaPath: "dock.png", mediaSha256: "d1", mime: "image/png" },
          { assetId: shen.id, role: "character", label: "沈叔", mediaPath: "shen.png", mediaSha256: "s1", mime: "image/png" },
          { assetId: key.id, role: "prop", label: "钥匙", mediaPath: "key.png", mediaSha256: "k1", mime: "image/png" },
        ],
        upstreamAdoptedTake: {
          shotId: shot1.id,
          shotTitle: shot1.title,
          takeId: v1A.takeId,
          takeVersion: 1,
          mediaPath: "assets/v1-a.mp4",
          mediaSha256: "sha_a1",
          trimInSec: 0,
          trimOutSec: 4,
          sameZone: true,
          usedTailAnchor: true,
          seamStatus: "aligned",
        },
      },
    }),
    summaryText: "shot2",
  });

  return { projects, projectId: created.project.id, epId, shot1, shot2, dock, canopy, shen, key, v1A, v1B };
}

describe("seam-continuity-audit (deterministic checks + pending visual review)", () => {
  it("keeps unverified seams strictly pending_watch (待看片), checks refs/version/plan, preserves F04 candidates, and invalidates review on upstream take switch", () => {
    const env = setupContinuityWorkspace();
    let ws = env.projects.openProject(env.projectId);
    const summary = auditEpisodeSeamsContinuity(ws, env.epId);
    expect(summary.totalSeams).toBe(1);
    let seam = summary.seams[0]!;

    expect(seam.refCheck.status).toBe("sent");
    expect(seam.versionCheck.status).toBe("aligned");
    expect(seam.planConflictCheck.status).toBe("consistent");
    expect(seam.visualStatus).toBe("pending_watch");
    expect(seam.visualLabel).toBe("待看片");
    expect(summary.pendingWatchCount).toBe(1);

    const v2Candidate = recordSuccessfulTakeInDb(env.projects, {
      projectId: env.projectId,
      shotId: env.shot1.id,
      kind: "video",
      media: { mediaPath: "assets/v2-a.mp4", mediaSha256: "sha_a2" },
      promptSnapshot: "p1 v2",
      providerInfo: "flow",
      durationSec: 4,
    });
    ws = env.projects.openProject(env.projectId);
    expect(ws.shots.find((s) => s.id === env.shot1.id)!.selectedVideoTakeId).toBe(env.v1A.takeId);

    const proof = { digest: seam.evidence!.digest, picture: true, action: true };
    expect(buildSeamVisualReviewUpdate(ws, seam, "verified")).toBeNull();
    expect(buildSeamVisualReviewUpdate(ws, seam, "verified", { ...proof, action: false })).toBeNull();
    expect(buildSeamVisualReviewUpdate(ws, seam, "verified", { ...proof, picture: false })).toBeNull();
    const patch = buildSeamVisualReviewUpdate(ws, seam, "verified", proof)!;
    env.projects.updateShot({ projectId: env.projectId, ...patch });
    ws = env.projects.openProject(env.projectId);
    seam = auditEpisodeSeamsContinuity(ws, env.epId).seams[0]!;
    expect(seam.visualStatus).toBe("verified");
    expect(seam.visualLabel).toBe("已看片通过");

    env.projects.selectTake({
      projectId: env.projectId,
      shotId: env.shot1.id,
      takeId: v2Candidate.takeId,
      kind: "video",
    });
    ws = env.projects.openProject(env.projectId);
    expect(ws.shots.find((s) => s.id === env.shot2.id)!.selectedVideoTakeId).toBe(env.v1B.takeId);
    seam = auditEpisodeSeamsContinuity(ws, env.epId).seams[0]!;
    expect(seam.versionCheck.status).toBe("stale_upstream");
    expect(seam.visualStatus).toBe("pending_watch");
    expect(seam.visualLabel).toBe("待看片");
    expect(seam.visualInvalidated).toBe(true);
    expect(buildSeamVisualReviewUpdate(ws, seam, "verified", proof)).toBeNull();
  });

  it("flags leaked excluded zone refs (雨棚) and missing required refs or plan conflicts deterministically", () => {
    const env = setupContinuityWorkspace();
    env.projects.withProjectDb(env.projectId, (db) => {
      db.run(
        `UPDATE jobs SET provider_snapshot = ? WHERE id = 'job_shot2'`,
        JSON.stringify({
          source: "provider",
          sourceId: "p1",
          providerLabel: "Seedance",
          protocol: "seedance-video",
          baseUrl: "https://example.test",
          modelId: "seedance",
          requestSnapshot: {
            referenceItems: [],
            sentReferenceItems: [
              { assetId: env.canopy.id, role: "scene", label: "雨棚", mediaPath: "canopy.png", mediaSha256: "c1", mime: "image/png" },
              { assetId: env.shen.id, role: "character", label: "沈叔", mediaPath: "shen.png", mediaSha256: "s1", mime: "image/png" },
            ],
            upstreamAdoptedTake: null,
          },
        }),
      );
    });

    const wsBefore = env.projects.openProject(env.projectId);
    const s2 = wsBefore.shots.find((s) => s.id === env.shot2.id)!;
    env.projects.updateShot({
      projectId: env.projectId,
      shotId: env.shot2.id,
      performanceSheet: {
        ...s2.performanceSheet!,
        continuityIn: {
          ...s2.performanceSheet!.continuityIn,
          lights: [{ fixture: "铁灯笼", state: "lit" }],
          propHolders: [{ propName: "钥匙", propAssetId: env.key.id, holder: "路人", hand: "left" }],
        },
      },
    });

    const wsAfter = env.projects.openProject(env.projectId);
    const s1 = wsAfter.shots.find((s) => s.id === env.shot1.id)!;
    const s2After = wsAfter.shots.find((s) => s.id === env.shot2.id)!;
    const seam = auditShotSeamContinuity(wsAfter, s1, s2After, 0, 1);
    expect(resolveShotContinuityPlan(s1)?.continuityOut?.propHolders?.find(p => p.propName === "钥匙")?.propAssetId).toBe(env.key.id);
    expect(resolveShotContinuityPlan(s2After)?.continuityIn?.propHolders).toContainEqual(
      expect.objectContaining({ propAssetId: env.key.id, holder: "路人" }),
    );

    expect(seam.refCheck.status).toBe("missing_required");
    expect(seam.refCheck.detail).toContain("露天码头");
    expect(seam.refCheck.detail).toContain("钥匙");
    expect(seam.refCheck.detail).toContain("雨棚");
    expect(seam.planConflictCheck.status).toBe("conflict");
    expect(seam.planConflictCheck.detail).toContain("铁灯笼");
    expect(seam.planConflictCheck.detail).toContain("钥匙");
    expect(seam.overallTone).toBe("danger");
  });
});
