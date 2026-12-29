import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { GenerationJobQueue } from "../jobs/job-queue";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { DirectorService } from "./director-service";

const tempDirs: string[] = [];
const origEnv = { ...process.env };

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

afterEach(() => {
  for (const k of Object.keys(process.env)) {
    if (!(k in origEnv)) delete process.env[k];
  }
  Object.assign(process.env, origEnv);
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("End-to-end Antigravity CLI runner + 3-state (first_frame / end_frame / video) continuity verification", () => {
  it("runs real DirectorService -> runAntigravityDirector subprocess lifecycle, enforces billing/env guards, and compiles distinct first_frame / end_frame / video plans", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-agy-e2e-"));
    tempDirs.push(base);

    const fakeHome = path.join(base, "home");
    const fakeBin = path.join(fakeHome, ".local", "bin");
    const settingsDir = path.join(fakeHome, ".gemini", "antigravity-cli");
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(settingsDir, { recursive: true });

    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.AGY_ADC_AUTH;

    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    const oauth = new OAuthManager(globalConfig, async () => undefined);
    const director = new DirectorService(projects, globalConfig, oauth);

    const ws = projects.createProject({
      name: "渡口实测剧",
      aspectRatio: "16:9",
      stylePreset: "冷雨写实电影感",
      initialScript: "雨棚下，林晚攥紧铜钥匙，头顶灯笼未亮。\n\n林晚冒雨走出雨棚来到露天码头，把钥匙交到沈叔右手，码头灯笼依旧熄灭。",
    });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;

    writeFileSync(path.join(settingsDir, "settings.json"), JSON.stringify({ useG1Credits: false }), "utf8");
    // 1. Missing agy binary -> clean actionable Chinese message
    process.env.PATH = "/usr/bin:/bin";
    const missingRes = await director.proposeSplit({
      projectId,
      episodeId,
      antigravity: { kind: "run" },
    });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.message).toContain("未找到官方 agy CLI");
    process.env.PATH = origEnv.PATH;

    // 2. Install executable mock `agy` binary at ~/.local/bin/agy that verifies isolated workspace files & permissions
    const agyPath = path.join(fakeBin, process.platform === "win32" ? "agy.exe" : "agy");
    const mockAgyScript = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("--agent --json-schema --output-format --print-timeout --sandbox");
  process.exit(0);
}
const agentMd = fs.readFileSync(path.join(process.cwd(), ".agents/agents/aivora-director.md"), "utf8");
const schema = JSON.parse(fs.readFileSync(path.join(process.cwd(), "director-schema.json"), "utf8"));
const task = JSON.parse(fs.readFileSync(path.join(process.cwd(), "director-task.json"), "utf8"));
if (!agentMd.includes("commandExecutionPolicy: off") || !schema.properties.handoffId) {
  console.error("invalid workspace files");
  process.exit(2);
}
const structured_output = {
  handoffId: task.ticket,
  assets: [
    { kind: "character", name: "林晚", description: "深蓝雨衣女子" },
    { kind: "character", name: "沈叔", description: "灰棉袄老渡工" },
    { kind: "scene", name: "雨棚", description: "铁皮候船雨棚" },
    { kind: "scene", name: "露天码头", description: "湿滑青石板无顶棚渡口" },
    { kind: "prop", name: "钥匙", description: "旧铜钥匙" }
  ],
  scenes: [
    {
      title: "第一场 · 从雨棚走向露天码头",
      locationName: "雨棚",
      locationZoneLabel: "雨棚",
      summary: "林晚从雨棚走出至露天码头交接钥匙",
      shots: [
        {
          title: "镜01 · 走出雨棚交接钥匙",
          scale: "中景",
          cameraMove: "跟拍",
          durationSec: 5,
          visualPrompt: "林晚从雨棚迈入夜雨中的露天码头，将铜钥匙递到沈叔右手。",
          dialogue: "",
          speaker: "",
          subtitle: "",
          sourceExcerpt: "林晚冒雨走出雨棚来到露天码头，把钥匙交到沈叔右手，码头灯笼依旧熄灭。",
          speakerStatus: "none",
          keyBeat: true,
          keyBeatReason: "跨空间移动与关键道具交接",
          videoPlanMode: "paid_video",
          characters: ["林晚", "沈叔"],
          continuityIn: {
            locationZoneLabel: "雨棚",
            excludedZoneLabels: [],
            characters: [{ characterName: "林晚", position: "雨棚边缘", facing: "露天码头", posture: "持钥欲行" }],
            propHolders: [{ propName: "钥匙", holder: "林晚", hand: "right", state: "紧握" }],
            lights: [{ fixture: "灯笼", state: "unlit", note: "" }],
            unknownFields: []
          },
          continuityOut: {
            locationZoneLabel: "露天码头",
            excludedZoneLabels: ["雨棚"],
            characters: [
              { characterName: "林晚", position: "湿石阶旁", facing: "画右", posture: "递出右手" },
              { characterName: "沈叔", position: "系缆桩旁", facing: "画左", posture: "接住钥匙" }
            ],
            propHolders: [{ propName: "钥匙", holder: "沈叔", hand: "right", state: "稳稳握住" }],
            lights: [{ fixture: "灯笼", state: "unlit", note: "" }],
            unknownFields: []
          },
          allowedChanges: [
            {
              kind: "zone_change",
              summary: "从雨棚走出至露天码头",
              storyJustification: "原文写明冒雨走出雨棚来到露天码头",
              fromValue: "雨棚",
              toValue: "露天码头",
              propName: "",
              fromHolder: "",
              toHolder: "",
              fixture: ""
            },
            {
              kind: "prop_transfer",
              summary: "钥匙从林晚交到沈叔右手",
              storyJustification: "原文写明把钥匙交到沈叔右手",
              fromValue: "",
              toValue: "",
              propName: "钥匙",
              fromHolder: "林晚",
              toHolder: "沈叔",
              fixture: ""
            }
          ]
        }
      ]
    }
  ]
};
console.log(JSON.stringify({ status: "SUCCESS", structured_output }));
`;
    if (process.platform !== "win32") {
      writeFileSync(agyPath, mockAgyScript, { encoding: "utf8", mode: 0o755 });
      chmodSync(agyPath, 0o755);

      // 3. Safety guard: useG1Credits=true in settings.json MUST block before running!
      writeFileSync(path.join(settingsDir, "settings.json"), JSON.stringify({ useG1Credits: true }), "utf8");
      const blockedCredits = await director.proposeSplit({
        projectId,
        episodeId,
        antigravity: { kind: "run" },
      });
      expect(blockedCredits.ok).toBe(false);
      expect(blockedCredits.message).toContain("Use AI Credits");

      // 4. Safety guard: GEMINI_API_KEY in env MUST block so paid API keys are never used!
      writeFileSync(path.join(settingsDir, "settings.json"), JSON.stringify({ useG1Credits: false }), "utf8");
      process.env.GEMINI_API_KEY = "AIzaShouldNeverBeUsed";
      const blockedEnv = await director.proposeSplit({
        projectId,
        episodeId,
        antigravity: { kind: "run" },
      });
      expect(blockedEnv.ok).toBe(false);
      expect(blockedEnv.message).toContain("API Key");
      delete process.env.GEMINI_API_KEY;

      // 5. Happy path: runs real subprocess, validates structured output, leaves shots untouched until applied!
      const okSplit = await director.proposeSplit({
        projectId,
        episodeId,
        antigravity: { kind: "run" },
      });
      expect(okSplit.ok).toBe(true);
      expect(okSplit.proposal?.providerSummary).toContain("Google Antigravity 导演 Agent");
      expect(projects.openProject(projectId).shots).toHaveLength(1); // still initial placeholder shot!

      // Apply proposal into SQLite
      const applied = director.applyProposal({
        projectId,
        episodeId,
        proposal: okSplit.proposal!,
      });
      expect(applied.ok).toBe(true);

      // Verify temp aivora-director-* folder was cleaned up
      const leakedDirs = readdirSync(tmpdir()).filter((n) => n.startsWith("aivora-director-"));
      expect(leakedDirs).toEqual([]);

      // 6. Verify 3-state continuity compilation (first_frame vs end_frame vs video) on the applied shot!
      const imgProv = globalConfig.saveProvider({
        name: "OpenAI Image",
        protocol: "openai-image",
        baseUrl: "https://api.openai.test/v1",
        models: ["gpt-image-1"],
        apiKey: "sk-img",
        enabled: true,
      });
      const vidProv = globalConfig.saveProvider({
        name: "Seedance",
        protocol: "seedance-video",
        baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
        models: ["doubao-seedance-2-0-260128"],
        apiKey: "ark-key",
        enabled: true,
      });
      for (const prov of [imgProv, vidProv]) {
        const catalog = globalConfig.getProviderCredentials(prov.id, "catalog")!;
        expect(globalConfig.saveProviderModelsIfUnchanged(catalog, prov.models)).toBe(true);
      }
      globalConfig.updateRouting({
        script: null,
        image: { source: "provider", sourceId: imgProv.id, modelId: "gpt-image-1" },
        video: { source: "provider", sourceId: vidProv.id, modelId: "doubao-seedance-2-0-260128" },
        tts: null,
      });

      const wsApplied = projects.openProject(projectId);
      const shot = wsApplied.shots[0]!;
      expect(existsSync(wsApplied.dirPath)).toBe(true);

      const queue = new GenerationJobQueue(projects, globalConfig, oauth, fetch, 1, 1);
      const firstFramePlan = queue.preparePlan({
        projectId,
        shotId: shot.id,
        kind: "image",
        targetRole: "first_frame",
      });
      const endFramePlan = queue.preparePlan({
        projectId,
        shotId: shot.id,
        kind: "image",
        targetRole: "end_frame",
      });
      const videoPlan = queue.preparePlan({
        projectId,
        shotId: shot.id,
        kind: "video",
      });

      // first_frame compiles ONLY opening state (雨棚 + 林晚持有钥匙)
      expect(firstFramePlan.promptPreview).toContain("开场空间区域：雨棚");
      expect(firstFramePlan.promptPreview).toContain("林晚持有（右手）");
      expect(firstFramePlan.promptPreview).not.toContain("沈叔持有");

      // end_frame compiles ONLY ending state (露天码头 + 沈叔持有钥匙 + 不回退旧空间)
      expect(endFramePlan.promptPreview).toContain("收镜空间区域：露天码头");
      expect(endFramePlan.promptPreview).toContain("沈叔持有（右手）");
      expect(endFramePlan.promptPreview).toContain("按剧情进入收镜目标空间，不复制首帧背景");

      // video compiles full motion transition (钥匙开场由林晚持有，收镜交到沈叔手上)
      expect(videoPlan.promptPreview).toContain("钥匙开场由林晚持有，收镜交到沈叔手上");
    }

    projects.closeAll();
    globalConfig.close();
  });
});
