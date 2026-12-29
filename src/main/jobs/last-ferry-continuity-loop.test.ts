import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compileConcreteContinuityDirectives } from "../../shared/continuity-validator";
import { buildShotEndFramePrompt } from "../../shared/prompt-compiler";
import type { DirectorProposal } from "../../shared/types/jobs";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { applyDirectorProposalToDb } from "../skills/director-apply-proposal";
import { computeEpisodeDependencySha256, computeScriptSha256 } from "../skills/proposal-snapshot";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";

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

describe("《最后一班渡船》结构化连戏场记与旧工程兼容回归", () => {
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

    // First and last frames are still images at different instants, not the entire action.
    const first = compileConcreteContinuityDirectives(wsAfter, shotB, shotA, "first_frame").join("；");
    const last = compileConcreteContinuityDirectives(wsAfter, shotB, shotA, "end_frame").join("；");
    const motion = compileConcreteContinuityDirectives(wsAfter, shotB, shotA, "video").join("；");
    expect(first).toContain("钥匙：林晚持有（右手）");
    expect(first).not.toContain("沈叔持有");
    expect(last).toContain("钥匙：沈叔持有（右手）");
    expect(last).not.toContain("林晚持有");
    expect(motion).toContain("开场由林晚持有，收镜交到沈叔手上");
    const switched = structuredClone(shotB);
    const sheet = switched.performanceSheet!;
    sheet.allowedChanges = [];
    sheet.continuityOut!.propHolders = [{ ...sheet.continuityIn!.propHolders![0]!, hand: "left" }];
    const handoff = compileConcreteContinuityDirectives(wsAfter, switched, shotA, "video").join("；");
    expect(handoff).toContain("始终由林晚持有");
    expect(handoff).toContain("开场林晚·右手");
    expect(handoff).toContain("收镜林晚·左手");
    expect(handoff).not.toContain("不换手");
    expect(buildShotEndFramePrompt(wsAfter, shotB)).toContain("目标尾帧静态画面");
  });

  it("2) 旧工程缺少 locationZoneId 与 continuity 字段时仍可正常打开并组装计划", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-legacy-open-"));
    tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    const demo = projects.openDemoProject();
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
    const catalog = globalConfig.getProviderCredentials(imgProv.id, "catalog")!;
    expect(globalConfig.saveProviderModelsIfUnchanged(catalog, imgProv.models)).toBe(true);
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
});
