import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatFlowPromptForShot } from "../../shared/performance-sheet";
import type { DirectorProposal } from "../../shared/types/jobs";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { exportExternalShotPack } from "../media/external-pack";
import { readExternalPackManifest } from "../media/external-pack-provenance";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { extractPreviousShotTailFrame } from "../media/tail-frame-handoff";
import { applyDirectorProposalToDb } from "../skills/director-apply-proposal";
import { computeEpisodeDependencySha256, computeScriptSha256 } from "../skills/proposal-snapshot";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import type { LockedProviderSnapshot } from "./job-persistence";
import { GenerationJobQueue } from "./job-queue";
import { detectGenerationPlanDrift } from "./plan-drift";

const tempDirs: string[] = [];
const openProjectStores: ProjectStore[] = [];
const openGlobalStores: GlobalConfigStore[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

function trackStores(base: string) {
  const projects = new ProjectStore(path.join(base, "ws"));
  const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
  openProjectStores.push(projects);
  openGlobalStores.push(globalConfig);
  return { projects, globalConfig };
}

afterEach(() => {
  while (openProjectStores.length > 0) {
    try {
      openProjectStores.pop()!.closeAll();
    } catch {
      // ignore double close
    }
  }
  while (openGlobalStores.length > 0) {
    try {
      openGlobalStores.pop()!.close();
    } catch {
      // ignore double close
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeDistinctColorPng(ffmpegPath: string, outPath: string, hexColor: string): Promise<Buffer> {
  await runMediaBinary(ffmpegPath, [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${hexColor}:s=64x64:d=0.1`,
    "-frames:v",
    "1",
    outPath,
  ]);
  return readFileSync(outPath);
}

async function makeTwoPhaseVideoMp4(
  ffmpegPath: string,
  outPath: string,
  adoptedColor: string,
  discardedTailColor: string,
): Promise<Buffer> {
  // 0.0-3.6s adoptedColor, 3.6-5.0s discardedTailColor so trim [1.0..3.5s] MUST yield adoptedColor!
  await runMediaBinary(ffmpegPath, [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${adoptedColor}:s=160x90:r=24:d=3.6`,
    "-f",
    "lavfi",
    "-i",
    `color=c=${discardedTailColor}:s=160x90:r=24:d=1.4`,
    "-filter_complex",
    "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map",
    "[v]",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    outPath,
  ]);
  return readFileSync(outPath);
}

async function sampleCenterRgb(ffmpegPath: string, imagePath: string): Promise<[number, number, number]> {
  const rawPath = `${imagePath}.rgb`;
  await runMediaBinary(ffmpegPath, [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-i",
    imagePath,
    "-vf",
    "scale=1:1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    rawPath,
  ]);
  const bytes = readFileSync(rawPath);
  return [bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0];
}

describe("《最后一班渡船》Commit 1 最小闭环回归（结构化连戏场记 → 视频/生图/Flow 请求 → 接缝保护）", () => {
  it("1) 导演提案采纳前严格校验无依据换场/开灯/道具跳变，保留 unknown 不编造，且兼容无新字段的旧工程", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-lastferry-prop-"));
    tempDirs.push(base);
    const { projects } = trackStores(base);

    const created = projects.createProject({
      name: "最后一班渡船",
      aspectRatio: "16:9",
      stylePreset: "电影写实雨夜",
    });
    const projectId = created.project.id;
    const epId = created.episodes[0]!.id;
    const scriptText = [
      "雨棚下，林晚手里紧攥铜钥匙，头顶旧灯笼熄灭。",
      "林晚冒雨走出雨棚来到露天码头，把钥匙交到沈叔手上，码头灯笼依旧没亮。",
      "露天码头，沈叔握紧钥匙目送末班渡船离岸，灯笼仍保持熄灭。",
    ].join("\n\n");
    projects.updateEpisode({ projectId, episodeId: epId, scriptText });

    const wsBefore = projects.openProject(projectId);
    const targetScriptSha256 = computeScriptSha256(scriptText);
    const targetDependencySha256 = computeEpisodeDependencySha256(wsBefore, epId);

    // A. Invalid proposal: unjustified zone switch (雨棚 -> 露天码头) + unjustified light turning on (unlit -> lit)
    const invalidZoneAndLight: DirectorProposal = {
      proposalId: "prop_ferry_invalid_1",
      targetProjectId: projectId,
      targetEpisodeId: epId,
      targetScriptSha256,
      targetDependencySha256,
      sourceMode: "offline_preview",
      providerSummary: "test",
      assets: [
        { name: "林晚", kind: "character", description: "深蓝雨衣年轻女子" },
        { name: "沈叔", kind: "character", description: "灰色棉袄老渡工" },
        { name: "雨棚", kind: "scene", description: "铁皮候船雨棚" },
        { name: "露天码头", kind: "scene", description: "湿滑青石板露天渡口" },
        { name: "钥匙", kind: "prop", description: "老式黄铜渡口钥匙" },
      ],
      scenes: [
        {
          title: "场1：雨棚与露天码头尾声",
          locationName: "雨棚",
          locationZoneId: "zone_canopy",
          locationZoneLabel: "雨棚",
          summary: "末班渡船临行",
          shots: [
            {
              title: "镜A：雨棚持钥",
              scale: "中景",
              cameraMove: "固定",
              durationSec: 4,
              visualPrompt: "林晚站在雨棚下，右手紧握钥匙，头顶灯笼未亮。",
              dialogue: "",
              speaker: "",
              subtitle: "",
              characters: ["林晚"],
              sourceExcerpt: "雨棚下，林晚手里紧攥铜钥匙，头顶旧灯笼熄灭。",
              continuityIn: {
                locationZoneId: "zone_canopy",
                locationZoneLabel: "雨棚",
                lights: [{ fixture: "灯笼", state: "unlit" }],
                propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right" }],
              },
              continuityOut: {
                locationZoneId: "zone_canopy",
                locationZoneLabel: "雨棚",
                lights: [{ fixture: "灯笼", state: "unlit" }],
                propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right" }],
              },
            },
            {
              title: "镜B：露天码头突现亮灯",
              scale: "中景",
              cameraMove: "固定",
              durationSec: 4,
              visualPrompt: "林晚来到露天码头，灯笼突然亮起。",
              dialogue: "",
              speaker: "",
              subtitle: "",
              characters: ["林晚", "沈叔"],
              sourceExcerpt: "林晚冒雨走出雨棚来到露天码头，把钥匙交到沈叔手上，码头灯笼依旧没亮。",
              continuityIn: {
                locationZoneId: "zone_open_dock",
                locationZoneLabel: "露天码头",
                excludedZoneLabels: ["雨棚"],
                lights: [{ fixture: "灯笼", state: "lit" }],
                propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "right" }],
              },
            },
          ],
        },
      ],
    };

    const badRes = applyDirectorProposalToDb(projects, {
      projectId,
      episodeId: epId,
      proposal: invalidZoneAndLight,
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.continuityErrors?.map((e) => e.code)).toEqual(
      expect.arrayContaining([
        "UNJUSTIFIED_ZONE_CHANGE",
        "UNJUSTIFIED_LIGHT_CHANGE",
        "UNJUSTIFIED_PROP_HOLDER_JUMP",
      ]),
    );
    // Zero DB side effects on validation rejection
    expect(projects.openProject(projectId).shots).toHaveLength(wsBefore.shots.length);

    // B. Valid proposal: explicit zone justification, lantern stays unlit, key transfer declared, unknown stays "unknown"
    const validProposal: DirectorProposal = {
      ...invalidZoneAndLight,
      proposalId: "prop_ferry_valid_1",
      scenes: [
        {
          title: "场1：末班渡口",
          locationName: "露天码头",
          locationZoneId: "zone_open_dock",
          locationZoneLabel: "露天码头",
          summary: "从雨棚走出到露天码头交接钥匙",
          shots: [
            {
              title: "镜A：雨棚持钥",
              scale: "中景",
              cameraMove: "固定",
              durationSec: 4,
              visualPrompt: "雨棚下林晚右手紧握铜钥匙，灯笼熄灭。",
              dialogue: "",
              speaker: "",
              subtitle: "",
              characters: ["林晚"],
              sourceExcerpt: "雨棚下，林晚手里紧攥铜钥匙，头顶旧灯笼熄灭。",
              continuityIn: {
                locationZoneId: "zone_canopy",
                locationZoneLabel: "雨棚",
                characters: [{ characterName: "林晚", position: "未知", facing: "unknown" }],
                lights: [
                  { fixture: "灯笼", state: "unlit" },
                  { fixture: "远岸航标灯", state: "unknown" },
                ],
                propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right" }],
              },
              continuityOut: {
                locationZoneId: "zone_canopy",
                locationZoneLabel: "雨棚",
                lights: [{ fixture: "灯笼", state: "unlit" }],
                propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right" }],
              },
            },
            {
              title: "镜B：露天码头交接钥匙",
              scale: "中景",
              cameraMove: "固定",
              durationSec: 5,
              visualPrompt: "露天码头雨夜，林晚把铜钥匙交到沈叔手上，灯笼保持熄灭。",
              dialogue: "",
              speaker: "",
              subtitle: "",
              characters: ["林晚", "沈叔"],
              sourceExcerpt: "林晚冒雨走出雨棚来到露天码头，把钥匙交到沈叔手上，码头灯笼依旧没亮。",
              continuityIn: {
                locationZoneId: "zone_open_dock",
                locationZoneLabel: "露天码头",
                excludedZoneLabels: ["雨棚"],
                characters: [
                  { characterName: "林晚", position: "画左湿石阶旁", facing: "画右" },
                  { characterName: "沈叔", position: "画右系缆桩旁", facing: "画左" },
                ],
                lights: [{ fixture: "灯笼", state: "unlit" }],
                propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right" }],
              },
              continuityOut: {
                locationZoneId: "zone_open_dock",
                locationZoneLabel: "露天码头",
                excludedZoneLabels: ["雨棚"],
                lights: [{ fixture: "灯笼", state: "unlit" }],
                propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "right" }],
              },
              allowedChanges: [
                {
                  kind: "zone_change",
                  summary: "林晚走出雨棚来到露天码头",
                  storyJustification: "剧本明确写明林晚冒雨走出雨棚送行",
                },
                {
                  kind: "prop_transfer",
                  propName: "钥匙",
                  fromHolder: "林晚",
                  toHolder: "沈叔",
                  summary: "林晚将铜钥匙递交到沈叔右手",
                  storyJustification: "临行托付渡口钥匙",
                },
              ],
            },
            {
              title: "镜C：沈叔持钥目送",
              scale: "近景",
              cameraMove: "固定",
              durationSec: 4,
              visualPrompt: "露天码头，沈叔握着铜钥匙目送渡船远去，灯笼始终未亮。",
              dialogue: "",
              speaker: "",
              subtitle: "",
              characters: ["沈叔"],
              sourceExcerpt: "露天码头，沈叔握紧钥匙目送末班渡船离岸，灯笼仍保持熄灭。",
              continuityIn: {
                locationZoneId: "zone_open_dock",
                locationZoneLabel: "露天码头",
                excludedZoneLabels: ["雨棚"],
                lights: [{ fixture: "灯笼", state: "unlit" }],
                propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "right" }],
              },
              continuityOut: {
                locationZoneId: "zone_open_dock",
                locationZoneLabel: "露天码头",
                excludedZoneLabels: ["雨棚"],
                lights: [{ fixture: "灯笼", state: "unlit" }],
                propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "right" }],
              },
            },
          ],
        },
      ],
    };

    const okRes = applyDirectorProposalToDb(projects, {
      projectId,
      episodeId: epId,
      proposal: validProposal,
    });
    expect(okRes.ok).toBe(true);
    const wsAfter = projects.openProject(projectId);
    const scene = wsAfter.scenes.find((s) => s.title.includes("末班渡口"))!;
    expect(scene.locationZoneId).toBe("zone_open_dock");
    expect(scene.locationZoneLabel).toBe("露天码头");

    const shotA = wsAfter.shots.find((s) => s.title.includes("镜A"))!;
    expect(shotA.performanceSheet?.continuityIn?.characters?.[0]?.position).toBe("unknown");
    expect(shotA.performanceSheet?.continuityIn?.unknownFields).toEqual(
      expect.arrayContaining(["character:林晚:position", "light:远岸航标灯"]),
    );

    const shotB = wsAfter.shots.find((s) => s.title.includes("镜B"))!;
    expect(shotB.performanceSheet?.continuityIn?.propHolders?.[0]?.holder).toBe("林晚");
    expect(shotB.performanceSheet?.continuityOut?.propHolders?.[0]?.holder).toBe("沈叔");
  });

  it("2) 旧工程缺少 locationZoneId 与 continuity 字段时仍可正常打开并组装计划", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-legacy-open-"));
    tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    const demo = projects.openDemoProject();
    // Simulate legacy SQLite columns being NULL
    projects.withProjectDb(demo.project.id, (db) => {
      db.run(
        `UPDATE scenes SET location_zone_id = NULL, location_zone_label = NULL, scene_ref_asset_ids_json = NULL`,
      );
      db.run(`UPDATE shots SET performance_sheet_json = NULL`);
    });

    const imgProv = globalConfig.saveProvider({
      name: "OpenAI Image",
      protocol: "openai-image",
      baseUrl: "https://api.openai.test/v1",
      models: ["gpt-image-1"],
      apiKey: "sk-legacy",
      enabled: true,
    });
    globalConfig.updateRouting({
      script: null,
      image: { source: "provider", sourceId: imgProv.id, modelId: "gpt-image-1" },
      video: null,
      tts: null,
    });

    const reopened = projects.openProject(demo.project.id);
    expect(reopened.scenes.length).toBeGreaterThan(0);
    expect(reopened.scenes[0]!.locationZoneId).toBeNull();
    const queue = new GenerationJobQueue(projects, globalConfig, oauth, fetch, 1, 1);
    const plan = queue.preparePlan({
      projectId: reopened.project.id,
      shotId: reopened.shots[0]!.id,
      kind: "image",
    });
    expect(plan.canRun).toBe(true);
    expect(plan.continuityDirectives).toEqual([]);
  });

  it("3) 《最后一班渡船》端到端抓包回归：不带雨棚参考、灯笼熄灭、钥匙持有人正确、不支持多参考时拦截(0请求)、跨区拒抽尾帧、同区按采用区间抽尾帧、换版不覆盖旧素材", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const ffmpegPath = ff.ffmpegPath!;

    const base = mkdtempSync(path.join(tmpdir(), "aivora-lastferry-e2e-"));
    tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    // Distinct colored raster PNGs so we can prove byte-for-byte which reference images go out over HTTP
    const rainCanopyBuf = await makeDistinctColorPng(ffmpegPath, path.join(base, "canopy.png"), "0xcc1111");
    const openDockBuf = await makeDistinctColorPng(ffmpegPath, path.join(base, "dock.png"), "0x1144cc");
    const linWanBuf = await makeDistinctColorPng(ffmpegPath, path.join(base, "linwan.png"), "0x11aa44");
    const shenShuBuf = await makeDistinctColorPng(ffmpegPath, path.join(base, "shenshu.png"), "0xddaa11");
    const brassKeyBuf = await makeDistinctColorPng(ffmpegPath, path.join(base, "key.png"), "0xaa22cc");

    const rainCanopyB64 = rainCanopyBuf.toString("base64");
    const openDockB64 = openDockBuf.toString("base64");
    const linWanB64 = linWanBuf.toString("base64");
    const shenShuB64 = shenShuBuf.toString("base64");
    const brassKeyB64 = brassKeyBuf.toString("base64");

    // Distinct 2-phase video for Shot B: 0-3.6s GREEN (adopted trim 1.0..3.5s), 3.6-5.0s RED (discarded tail!)
    const shotBV1Path = path.join(base, "shotB_v1.mp4");
    const shotBV1Buf = await makeTwoPhaseVideoMp4(ffmpegPath, shotBV1Path, "0x11bb33", "0xee1111");
    const shotBV2Path = path.join(base, "shotB_v2.mp4");
    await makeTwoPhaseVideoMp4(ffmpegPath, shotBV2Path, "0x2255ee", "0xee1111");
    const shotAV1Path = path.join(base, "shotA_v1.mp4");
    await makeTwoPhaseVideoMp4(ffmpegPath, shotAV1Path, "0xcc1111", "0xcc1111");
    const shotCV1Path = path.join(base, "shotC_v1.mp4");
    await makeTwoPhaseVideoMp4(ffmpegPath, shotCV1Path, "0x336699", "0x336699");

    const created = projects.createProject({
      name: "最后一班渡船",
      aspectRatio: "16:9",
      stylePreset: "胶片冷雨夜写实",
    });
    const projectId = created.project.id;
    const epId = created.episodes[0]!.id;
    const ws0 = projects.openProject(projectId);
    const sceneId = ws0.scenes[0]!.id;

    // Create & lock 5 real raster assets
    const createLockedAsset = (kind: "character" | "scene" | "prop", name: string, desc: string, filePath: string) => {
      const asset = projects.createAsset({ projectId, kind, name, description: desc });
      projects.importAssetImageFromPath({ projectId, assetId: asset.id, sourceFilePath: filePath });
      projects.updateAsset({ projectId, assetId: asset.id, lockedRef: true });
      return projects.openProject(projectId).assets.find((a) => a.id === asset.id)!;
    };

    const rainCanopy = createLockedAsset("scene", "雨棚", "铁皮候船雨棚，顶部滴水", path.join(base, "canopy.png"));
    const openDock = createLockedAsset("scene", "露天码头", "临江湿滑青石板露天渡口，无顶棚", path.join(base, "dock.png"));
    const linWan = createLockedAsset("character", "林晚", "穿深蓝雨衣的年轻女子", path.join(base, "linwan.png"));
    const shenShu = createLockedAsset("character", "沈叔", "穿旧灰棉袄的老渡工", path.join(base, "shenshu.png"));
    const brassKey = createLockedAsset("prop", "钥匙", "系着红绳的旧铜钥匙", path.join(base, "key.png"));

    // Intentionally leave scene.location_asset_id pointing to 雨棚 (classic bleed trap!)
    projects.withProjectDb(projectId, (db) => {
      db.run(
        `UPDATE scenes SET title = ?, location_asset_id = ?, location_zone_id = ?, location_zone_label = ?, scene_ref_asset_ids_json = ? WHERE id = ?`,
        "场8：末班渡口送行",
        rainCanopy.id,
        "zone_canopy",
        "雨棚",
        JSON.stringify([rainCanopy.id, openDock.id]),
        sceneId,
      );
    });

    // Ensure 3 shots in this scene: 镜A (雨棚), 镜B (露天码头交接钥匙), 镜C (露天码头沈叔持钥匙目送)
    while (projects.openProject(projectId).shots.filter((s) => s.episodeId === epId).length < 3) {
      projects.createShot({ projectId, episodeId: epId, sceneId });
    }
    const [shotA, shotB, shotC] = projects
      .openProject(projectId)
      .shots.filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex)
      .slice(0, 3) as [
      ReturnType<ProjectStore["openProject"]>["shots"][number],
      ReturnType<ProjectStore["openProject"]>["shots"][number],
      ReturnType<ProjectStore["openProject"]>["shots"][number],
    ];

    projects.updateShot({
      projectId,
      shotId: shotA.id,
      title: "镜A：雨棚最后停顿",
      durationSec: 4,
      visualPrompt: "林晚在雨棚下握紧铜钥匙，回头看熄灭的旧灯笼。",
      characterAssetIds: [linWan.id],
      propAssetIds: [brassKey.id],
      performanceSheet: {
        intent: "雨棚告别前停顿",
        openingState: "林晚站在雨棚下右手攥紧钥匙",
        beats: [{ order: 1, timeRange: "0.0-4.0s", action: "林晚低头看一眼钥匙后迈步准备离开雨棚" }],
        keepConstraints: ["灯笼熄灭"],
        endingState: "林晚迈向雨棚边缘，钥匙仍在林晚右手",
        continuityIn: {
          locationZoneId: "zone_canopy",
          locationZoneLabel: "雨棚",
          sceneAssetId: rainCanopy.id,
          lights: [{ fixture: "灯笼", state: "unlit" }],
          propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right" }],
        },
        continuityOut: {
          locationZoneId: "zone_canopy",
          locationZoneLabel: "雨棚",
          sceneAssetId: rainCanopy.id,
          lights: [{ fixture: "灯笼", state: "unlit" }],
          propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right" }],
        },
        sourceMode: "offline_draft",
        providerSummary: "test",
        dependencyDigest: "",
        updatedAt: new Date().toISOString(),
      },
    });

    projects.updateShot({
      projectId,
      shotId: shotB.id,
      title: "镜B：露天码头交接钥匙",
      durationSec: 5,
      trimInSec: 1.0,
      trimOutSec: 3.5,
      videoGenMode: "multimodal_ref",
      characterAssetIds: [linWan.id, shenShu.id],
      propAssetIds: [brassKey.id],
      requiredRefAssetIds: [linWan.id, shenShu.id, openDock.id, brassKey.id],
      visualPrompt: "露天码头夜雨中，林晚将铜钥匙郑重交到沈叔手中，码头木柱上的灯笼未亮。",
      performanceSheet: {
        intent: "露天码头雨中交接渡口钥匙",
        openingState: "林晚站在画左湿石阶旁，右手持铜钥匙；沈叔站在画右系缆桩旁",
        beats: [
          { order: 1, timeRange: "0.0-2.5s", action: "林晚伸出右手把铜钥匙递向沈叔" },
          { order: 2, timeRange: "2.5-5.0s", action: "沈叔右手接过铜钥匙握紧，两人静默对视" },
        ],
        keepConstraints: ["露天码头无顶棚，不回雨棚", "灯笼保持熄灭"],
        endingState: "铜钥匙稳稳握在沈叔右手中",
        continuityIn: {
          locationZoneId: "zone_open_dock",
          locationZoneLabel: "露天码头",
          sceneAssetId: openDock.id,
          excludedZoneLabels: ["雨棚"],
          characters: [
            { characterName: "林晚", position: "画左湿石阶旁", facing: "画右" },
            { characterName: "沈叔", position: "画右系缆桩旁", facing: "画左" },
          ],
          lights: [{ fixture: "灯笼", state: "unlit" }],
          propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right" }],
        },
        continuityOut: {
          locationZoneId: "zone_open_dock",
          locationZoneLabel: "露天码头",
          sceneAssetId: openDock.id,
          excludedZoneLabels: ["雨棚"],
          lights: [{ fixture: "灯笼", state: "unlit" }],
          propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "right" }],
        },
        allowedChanges: [
          {
            kind: "zone_change",
            summary: "从雨棚走出至露天码头",
            storyJustification: "剧本写明林晚冒雨来到露天码头送行",
          },
          {
            kind: "prop_transfer",
            propName: "钥匙",
            fromHolder: "林晚",
            toHolder: "沈叔",
            summary: "钥匙从林晚交到沈叔手上",
            storyJustification: "林晚临行前将渡口钥匙交给沈叔保管",
          },
        ],
        sourceMode: "offline_draft",
        providerSummary: "test",
        dependencyDigest: "",
        updatedAt: new Date().toISOString(),
      },
    });

    projects.updateShot({
      projectId,
      shotId: shotC.id,
      title: "镜C：露天码头沈叔持钥目送",
      durationSec: 4,
      videoGenMode: "multimodal_ref",
      seamTransitionType: "tail_match",
      characterAssetIds: [shenShu.id],
      propAssetIds: [brassKey.id],
      requiredRefAssetIds: [shenShu.id, openDock.id, brassKey.id],
      visualPrompt: "露天码头，沈叔右手紧握铜钥匙望向离岸渡船，旧灯笼保持熄灭。",
      performanceSheet: {
        intent: "沈叔独立目送末班船",
        openingState: "沈叔仍在画右系缆桩旁，右手握紧刚接过的铜钥匙",
        beats: [{ order: 1, timeRange: "0.0-4.0s", action: "沈叔微抬眼望向江面，握钥匙的手指略收紧" }],
        keepConstraints: ["留在露天码头，不回雨棚", "灯笼保持熄灭", "钥匙始终在沈叔右手"],
        endingState: "沈叔立于露天码头雨中目送渡船",
        continuityIn: {
          locationZoneId: "zone_open_dock",
          locationZoneLabel: "露天码头",
          sceneAssetId: openDock.id,
          excludedZoneLabels: ["雨棚"],
          characters: [{ characterName: "沈叔", position: "画右系缆桩旁", facing: "江面" }],
          lights: [{ fixture: "灯笼", state: "unlit" }],
          propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "right" }],
        },
        continuityOut: {
          locationZoneId: "zone_open_dock",
          locationZoneLabel: "露天码头",
          sceneAssetId: openDock.id,
          excludedZoneLabels: ["雨棚"],
          lights: [{ fixture: "灯笼", state: "unlit" }],
          propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "right" }],
        },
        sourceMode: "offline_draft",
        providerSummary: "test",
        dependencyDigest: "",
        updatedAt: new Date().toISOString(),
      },
    });

    // Import adopted video takes on Shot A (雨棚) and Shot B (露天码头 v1)
    projects.importShotTakeFromPath({
      projectId,
      shotId: shotA.id,
      kind: "video",
      sourceFilePath: shotAV1Path,
      durationSec: 5.0,
    });
    projects.importShotTakeFromPath({
      projectId,
      shotId: shotB.id,
      kind: "video",
      sourceFilePath: shotBV1Path,
      durationSec: 5.0,
    });
    const takeBV1 = projects
      .openProject(projectId)
      .takes.find((t) => t.shotId === shotB.id && t.kind === "video")!;

    // ---- 3D-1. Cross-zone tail extraction (镜A 雨棚 -> 镜B 露天码头) MUST be refused! ----
    const crossZoneTail = await extractPreviousShotTailFrame({
      projects,
      projectId,
      shotId: shotB.id,
    });
    expect(crossZoneTail.ok).toBe(false);
    if (!crossZoneTail.ok) {
      expect(crossZoneTail.blockedReason).toBe("cross_zone");
      expect(crossZoneTail.message).toContain("不在同一空间区域");
    }

    // ---- 3D-2. Same-zone tail extraction (镜B 露天码头 -> 镜C 露天码头) uses ONLY adopted trim [1.0..3.5s]! ----
    const sameZoneTail = await extractPreviousShotTailFrame({
      projects,
      projectId,
      shotId: shotC.id,
    });
    expect(sameZoneTail.ok).toBe(true);
    if (sameZoneTail.ok) {
      expect(sameZoneTail.sourceTakeId).toBe(takeBV1.id);
      expect(sameZoneTail.sourceTrimInSec).toBe(1.0);
      expect(sameZoneTail.sourceTrimOutSec).toBe(3.5);
      // Verify extracted frame pixel color is GREEN (adopted window 1.0..3.5s), NOT RED (discarded 3.6..5.0s tail)!
      const wsTail = projects.openProject(projectId);
      const extractedAbs = path.join(wsTail.dirPath, sameZoneTail.mediaPath);
      expect(existsSync(extractedAbs)).toBe(true);
      const [r, g, b] = await sampleCenterRgb(ffmpegPath, extractedAbs);
      expect(g).toBeGreaterThan(r + 60);
      expect(g).toBeGreaterThan(b + 40);
      // Verify upstreamSeam provenance was persisted on 镜C
      const shotCAfterTail = wsTail.shots.find((s) => s.id === shotC.id)!;
      expect(shotCAfterTail.performanceSheet?.upstreamSeam?.sourceShotId).toBe(shotB.id);
      expect(shotCAfterTail.performanceSheet?.upstreamSeam?.sourceTakeId).toBe(takeBV1.id);
      expect(shotCAfterTail.performanceSheet?.upstreamSeam?.sourceTrimInSec).toBe(1.0);
      expect(shotCAfterTail.performanceSheet?.upstreamSeam?.sourceTrimOutSec).toBe(3.5);
      expect(shotCAfterTail.performanceSheet?.upstreamSeam?.status).toBe("aligned");
    }

    // ---- Configure providers & intercept REAL outgoing HTTP payloads ----
    const seedanceProv = globalConfig.saveProvider({
      name: "即梦 Seedance",
      protocol: "seedance-video",
      baseUrl: "https://ark.seedance.test/api/v3",
      models: ["doubao-seedance-2-0-260128"],
      apiKey: "ark-secret-key",
      enabled: true,
    });
    const klingProv = globalConfig.saveProvider({
      name: "可灵 Kling",
      protocol: "kling-video",
      baseUrl: "https://api.klingai.test",
      models: ["kling-v2-1"],
      apiKey: "kling-ak",
      secondaryKey: "kling-sk",
      enabled: true,
    });
    const openaiImgProv = globalConfig.saveProvider({
      name: "OpenAI Image",
      protocol: "openai-image",
      baseUrl: "https://api.openai.test/v1",
      models: ["gpt-image-1"],
      apiKey: "sk-img",
      enabled: true,
    });
    const comfyImgProv = globalConfig.saveProvider({
      name: "ComfyUI Worker",
      protocol: "comfy-worker",
      baseUrl: "https://comfy.worker.test",
      models: ["flux-dev"],
      apiKey: "comfy-tok",
      enabled: true,
    });

    globalConfig.updateRouting({
      script: null,
      image: { source: "provider", sourceId: openaiImgProv.id, modelId: "gpt-image-1" },
      video: { source: "provider", sourceId: seedanceProv.id, modelId: "doubao-seedance-2-0-260128" },
      tts: null,
    });

    const capturedRequests: Array<{ url: string; method: string; bodyText: string; json?: unknown }> = [];
    const mockFetch: typeof fetch = async (inputUrl, init) => {
      const url = typeof inputUrl === "string" ? inputUrl : inputUrl.toString();
      const method = init?.method ?? "GET";
      if (url.includes("/contents/generations/tasks") && method === "POST") {
        const bodyText = typeof init?.body === "string" ? init.body : "";
        capturedRequests.push({ url, method, bodyText, json: JSON.parse(bodyText) });
        return new Response(JSON.stringify({ id: "seedance_task_ferry_1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/contents/generations/tasks/seedance_task_ferry_1") && method === "GET") {
        return new Response(
          JSON.stringify({
            id: "seedance_task_ferry_1",
            status: "succeeded",
            content: { video_url: "https://cdn.seedance.test/ferry-out.mp4" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://cdn.seedance.test/ferry-out.mp4") {
        return new Response(new Uint8Array(shotBV1Buf), {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      }
      if (url.includes("/images/edits")) {
        const parts: string[] = [];
        if (init?.body instanceof FormData) {
          for (const [k, v] of init.body.entries()) {
            if (typeof v === "string") {
              parts.push(`${k}=${v}`);
            } else {
              const ab = await v.arrayBuffer();
              const sha = createHash("sha256").update(Buffer.from(ab)).digest("hex");
              parts.push(`${k}=[File:${v.name}:sha=${sha}]`);
            }
          }
        }
        capturedRequests.push({ url, method, bodyText: parts.join("\n") });
        return new Response(JSON.stringify({ data: [{ b64_json: openDockB64 }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected mockFetch call: ${method} ${url}`);
    };

    const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 1, 2);

    // ---- 3A-1. Dispatch REAL Seedance multimodal_ref request for 镜B (露天码头交接钥匙) ----
    const planB = queue.preparePlan({ projectId, shotId: shotB.id, kind: "video" });
    expect(planB.canRun).toBe(true);
    expect(planB.injectedRefs.map((r) => r.name)).toContain("露天码头");
    expect(planB.injectedRefs.map((r) => r.name)).not.toContain("雨棚");
    expect(planB.continuityDirectives).toEqual(
      expect.arrayContaining([
        expect.stringContaining("露天码头，不回雨棚"),
        expect.stringContaining("灯笼不亮/保持熄灭"),
        expect.stringContaining("钥匙开场由林晚持有，收镜交到沈叔手上"),
      ]),
    );

    const runB = await queue.confirmAndRun(planB);
    expect(runB.ok).toBe(true);
    expect(capturedRequests).toHaveLength(1);
    const seedancePayloadB = capturedRequests[0]!.json as {
      content: Array<{ type: string; text?: string; image_url?: { url: string }; role?: string }>;
    };
    const sentPromptB = seedancePayloadB.content.find((c) => c.type === "text")?.text ?? "";
    const sentImageUrlsB = seedancePayloadB.content
      .filter((c) => c.type === "image_url")
      .map((c) => c.image_url?.url ?? "");

    // Verify ZERO 雨棚 image leak & exact required images uploaded!
    expect(sentImageUrlsB.some((u) => u.includes(rainCanopyB64))).toBe(false);
    expect(sentImageUrlsB.some((u) => u.includes(openDockB64))).toBe(true);
    expect(sentImageUrlsB.some((u) => u.includes(linWanB64))).toBe(true);
    expect(sentImageUrlsB.some((u) => u.includes(shenShuB64))).toBe(true);
    expect(sentImageUrlsB.some((u) => u.includes(brassKeyB64))).toBe(true);

    // Verify concrete prompt directives (NOT generic "保持连续"!)
    expect(sentPromptB).toContain("露天码头，不回雨棚");
    expect(sentPromptB).toContain("灯笼不亮/保持熄灭");
    expect(sentPromptB).toContain("钥匙开场由林晚持有，收镜交到沈叔手上");
    expect(sentPromptB).toContain("钥匙从林晚交到沈叔手上");
    expect(sentPromptB).not.toContain("场景「雨棚」");

    // Verify request snapshot persisted inside jobs.provider_snapshot in SQLite
    const jobRowB = projects.openProject(projectId).jobs.find((j) => j.id === runB.job.id)!;
    const snapB = JSON.parse(jobRowB.providerSnapshot) as LockedProviderSnapshot;
    expect(snapB.requestSnapshot?.sentReferenceItems.map((r) => r.label)).toEqual(
      expect.arrayContaining(["林晚", "沈叔", "露天码头", "钥匙"]),
    );
    expect(snapB.requestSnapshot?.sentReferenceItems.some((r) => r.label === "雨棚")).toBe(false);
    expect(snapB.requestSnapshot?.upstreamAdoptedTake?.shotId).toBe(shotA.id);
    expect(snapB.requestSnapshot?.upstreamAdoptedTake?.sameZone).toBe(false);
    expect(snapB.requestSnapshot?.upstreamAdoptedTake?.usedTailAnchor).toBe(false);

    // ---- 3A-2. Dispatch REAL Seedance multimodal_ref request for 镜C (沈叔持钥匙目送) ----
    const planC = queue.preparePlan({ projectId, shotId: shotC.id, kind: "video" });
    expect(planC.canRun).toBe(true);
    expect(planC.upstreamAdoptedTake?.shotId).toBe(shotB.id);
    expect(planC.upstreamAdoptedTake?.takeId).toBe(takeBV1.id);
    expect(planC.upstreamAdoptedTake?.trimInSec).toBe(1.0);
    expect(planC.upstreamAdoptedTake?.trimOutSec).toBe(3.5);
    expect(planC.upstreamAdoptedTake?.sameZone).toBe(true);
    expect(planC.upstreamAdoptedTake?.usedTailAnchor).toBe(true);
    expect(planC.upstreamAdoptedTake?.seamStatus).toBe("aligned");

    const runC = await queue.confirmAndRun(planC);
    expect(runC.ok).toBe(true);
    const seedancePayloadC = capturedRequests[1]!.json as {
      content: Array<{ type: string; text?: string; image_url?: { url: string } }>;
    };
    const sentPromptC = seedancePayloadC.content.find((c) => c.type === "text")?.text ?? "";
    const sentImageUrlsC = seedancePayloadC.content
      .filter((c) => c.type === "image_url")
      .map((c) => c.image_url?.url ?? "");

    expect(sentImageUrlsC.some((u) => u.includes(rainCanopyB64))).toBe(false);
    expect(sentImageUrlsC.some((u) => u.includes(openDockB64))).toBe(true);
    expect(sentImageUrlsC.some((u) => u.includes(shenShuB64))).toBe(true);
    expect(sentImageUrlsC.some((u) => u.includes(brassKeyB64))).toBe(true);
    expect(sentPromptC).toContain("露天码头，不回雨棚");
    expect(sentPromptC).toContain("灯笼不亮/保持熄灭");
    expect(sentPromptC).toContain("钥匙始终由沈叔持有");
    expect(sentPromptC).toContain("采用区间 1.00–3.50s");

    const jobRowC = projects.openProject(projectId).jobs.find((j) => j.id === runC.job.id)!;
    const snapC = JSON.parse(jobRowC.providerSnapshot) as LockedProviderSnapshot;
    expect(snapC.requestSnapshot?.upstreamAdoptedTake?.takeId).toBe(takeBV1.id);
    expect(snapC.requestSnapshot?.upstreamAdoptedTake?.trimInSec).toBe(1.0);
    expect(snapC.requestSnapshot?.upstreamAdoptedTake?.trimOutSec).toBe(3.5);

    // ---- 3A-3. OpenAI Image request for 镜B attaches 露天码头 and NEVER 雨棚 ----
    const planBImg = queue.preparePlan({ projectId, shotId: shotB.id, kind: "image" });
    expect(planBImg.canRun).toBe(true);
    const runBImg = await queue.confirmAndRun(planBImg);
    expect(runBImg.ok).toBe(true);
    const imgBody = capturedRequests[2]!.bodyText;
    const canopySha = createHash("sha256").update(rainCanopyBuf).digest("hex");
    const dockSha = createHash("sha256").update(openDockBuf).digest("hex");
    expect(imgBody).toContain(dockSha);
    expect(imgBody).not.toContain(canopySha);

    // ---- 3B. Flow Prompt & External Pack Export carry exact concrete directives & zero 雨棚 SHA leak ----
    const wsForFlow = projects.openProject(projectId);
    const flowB = formatFlowPromptForShot({
      workspace: wsForFlow,
      shot: wsForFlow.shots.find((s) => s.id === shotB.id)!,
      mode: "performance_sheet",
    });
    expect(flowB.prompt).toContain("露天码头，不回雨棚");
    expect(flowB.prompt).toContain("灯笼不亮/保持熄灭");
    expect(flowB.prompt).toContain("钥匙开场由林晚持有，收镜交到沈叔手上");
    expect(flowB.prompt).not.toContain("场景：雨棚");

    const flowC = formatFlowPromptForShot({
      workspace: wsForFlow,
      shot: wsForFlow.shots.find((s) => s.id === shotC.id)!,
      mode: "performance_sheet",
    });
    expect(flowC.prompt).toContain("钥匙始终由沈叔持有");

    const packOutRoot = path.join(base, "flow-pack");
    const packRes = exportExternalShotPack({
      workspace: wsForFlow,
      projectDir: wsForFlow.dirPath,
      episodeId: epId,
      targetDir: packOutRoot,
    });
    expect(packRes.ok).toBe(true);
    const manifest = readExternalPackManifest(packRes.outputDir!);
    const manifestShotB = manifest?.shots.find((s) => s.shotId === shotB.id);
    expect(manifestShotB?.referenceAssetShas.some((s) => s.includes("露天码头"))).toBe(true);
    expect(manifestShotB?.referenceAssetShas.some((s) => s.includes("雨棚"))).toBe(false);

    // ---- 3C. Unsupported reference model/mode MUST block with explicit reason and 0 HTTP calls! ----
    const callsBeforeBlockTests = capturedRequests.length;

    // 3C-1: Kling (first_frame) cannot send all 4 required refs -> block!
    projects.updateShot({ projectId, shotId: shotB.id, videoGenMode: "first_frame" });
    globalConfig.updateRouting({
      script: null,
      image: { source: "provider", sourceId: comfyImgProv.id, modelId: "flux-dev" },
      video: { source: "provider", sourceId: klingProv.id, modelId: "kling-v2-1" },
      tts: null,
    });
    const blockedKling = queue.preparePlan({ projectId, shotId: shotB.id, kind: "video" });
    expect(blockedKling.canRun).toBe(false);
    expect(blockedKling.blockingReason).toContain("防静默丢图已拦截提交");
    expect(blockedKling.blockingReason).toContain("露天码头");
    await expect(queue.confirmAndRun(blockedKling)).rejects.toThrow("防静默丢图已拦截提交");

    // 3C-2: Seedance left on first_frame mode with 4 required refs -> block & suggest multimodal_ref!
    globalConfig.updateRouting({
      script: null,
      image: { source: "provider", sourceId: comfyImgProv.id, modelId: "flux-dev" },
      video: { source: "provider", sourceId: seedanceProv.id, modelId: "doubao-seedance-2-0-260128" },
      tts: null,
    });
    const blockedSeedanceSingle = queue.preparePlan({ projectId, shotId: shotB.id, kind: "video" });
    expect(blockedSeedanceSingle.canRun).toBe(false);
    expect(blockedSeedanceSingle.blockingReason).toContain("multimodal_ref");

    // 3C-3: ComfyUI single-ref image adapter with 4 required refs -> block!
    const blockedComfyImg = queue.preparePlan({ projectId, shotId: shotB.id, kind: "image" });
    expect(blockedComfyImg.canRun).toBe(false);
    expect(blockedComfyImg.blockingReason).toContain("仅支持上传 1 张主参考图");
    expect(blockedComfyImg.blockingReason).toContain("防静默丢图已拦截提交");

    // Prove ZERO HTTP calls leaked across all 3 unsupported-ref attempts!
    expect(capturedRequests).toHaveLength(callsBeforeBlockTests);

    // ---- 3E. Upstream take switch marks ONLY dependent downstream seam needs_review & preserves ALL selected takes! ----
    // Select an established video take & end frame on 镜C
    projects.importShotTakeFromPath({
      projectId,
      shotId: shotC.id,
      kind: "video",
      sourceFilePath: shotCV1Path,
      durationSec: 4.0,
    });
    projects.updateShot({
      projectId,
      shotId: shotC.id,
      endFrameMediaPath: "assets/locked-end-c.png",
    });
    const wsBeforeSwitch = projects.openProject(projectId);
    const shotCBeforeSwitch = wsBeforeSwitch.shots.find((s) => s.id === shotC.id)!;
    const origCSelectedVideo = shotCBeforeSwitch.selectedVideoTakeId;
    const origCSelectedImage = shotCBeforeSwitch.selectedImageTakeId;
    const origCEndFrame = shotCBeforeSwitch.endFrameMediaPath;
    expect(origCSelectedVideo).toBeTruthy();
    expect(origCSelectedImage).toBeTruthy();

    // Prepare a plan for 镜C BEFORE switching 镜B's take, to verify drift guard catches the switch too!
    const preSwitchPlanC = queue.preparePlan({ projectId, shotId: shotC.id, kind: "video" });

    // Import v2 candidate on 镜B (preserving v1), then explicitly switch 镜B to v2
    projects.importShotTakeFromPath({
      projectId,
      shotId: shotB.id,
      kind: "video",
      sourceFilePath: shotBV2Path,
      durationSec: 5.0,
      preserveExistingSelection: true,
    });
    const takesB = projects
      .openProject(projectId)
      .takes.filter((t) => t.shotId === shotB.id && t.kind === "video")
      .sort((a, b) => a.versionNumber - b.versionNumber);
    const takeBV2 = takesB[takesB.length - 1]!;
    expect(takeBV2.id).not.toBe(takeBV1.id);

    projects.selectTake({ projectId, shotId: shotB.id, takeId: takeBV2.id, kind: "video" });

    const wsAfterSwitch = projects.openProject(projectId);
    const shotCAfterSwitch = wsAfterSwitch.shots.find((s) => s.id === shotC.id)!;
    const shotAAfterSwitch = wsAfterSwitch.shots.find((s) => s.id === shotA.id)!;

    // 1) 镜C's seam is marked needs_review
    expect(shotCAfterSwitch.performanceSheet?.upstreamSeam?.status).toBe("needs_review");
    // 2) ZERO downstream selected takes or endFrame overwritten!
    expect(shotCAfterSwitch.selectedVideoTakeId).toBe(origCSelectedVideo);
    expect(shotCAfterSwitch.selectedImageTakeId).toBe(origCSelectedImage);
    expect(shotCAfterSwitch.endFrameMediaPath).toBe(origCEndFrame);
    // 3) Upstream non-dependent shot 镜A is untouched
    expect(shotAAfterSwitch.performanceSheet?.upstreamSeam).toBeUndefined();
    // 4) Plan-builder surfaces seam needs_review notice & plan-drift pauses pre-switch plan!
    const postSwitchPlanC = queue.preparePlan({ projectId, shotId: shotC.id, kind: "video" });
    expect(postSwitchPlanC.upstreamAdoptedTake?.seamStatus).toBe("needs_review");
    expect(postSwitchPlanC.modelPolicyNotice).toContain("待复核");
    const drift = detectGenerationPlanDrift(wsAfterSwitch, preSwitchPlanC);
    expect(drift.drifted).toBe(true);
    expect(drift.reasons).toContain("上一镜采用版本/接缝状态");
  });
});
