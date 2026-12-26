import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeEpisodeScriptDigest } from "../../shared/script-sync";
import { ProjectStore } from "../storage/project-store";
import { matchExternalDropWithProvenance } from "./external-pack-provenance";
import { exportExternalShotPack } from "./external-pack";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

describe("External shot pack reference asset bundling & Chinese prompt parity", () => {
  it("bundles locked character (with shot variant), scene, and prop raster refs into 参考资产/ and enriches Chinese prompts", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-extrefs-"));
    tempDirs.push(base);
    const store = new ProjectStore(path.join(base, "ws"));
    try {
      const ws = store.createProject({ name: "雨夜戏", aspectRatio: "16:9" });
      const ep = ws.episodes[0]!;
      const scene = ws.scenes[0]!;
      const shot = ws.shots[0]!;

      mkdirSync(path.join(ws.dirPath, "assets"), { recursive: true });
      const relCharBase = "assets/char_linwan.png";
      const relCharVar = "assets/char_linwan_raincoat.png";
      const relScene = "assets/scene_dock.png";
      const relProp = "assets/prop_key.png";
      const relFrame = "assets/shot1_frame.png";
      for (const rel of [relCharBase, relCharVar, relScene, relProp, relFrame]) {
        const abs = path.join(ws.dirPath, rel);
        writeFileSync(abs, TINY_PNG);
      }

      store.importShotTakeFromPath({
        projectId: ws.project.id,
        shotId: shot.id,
        kind: "image",
        sourceFilePath: path.join(ws.dirPath, relFrame),
      });
      const latest = store.openProject(ws.project.id);
      const scriptText = "林晚身穿黑雨衣站在露天码头，手里握着铜钥匙。";
      const patched = {
        ...latest,
        episodes: [
          {
            ...ep,
            scriptText,
            appliedScriptDigest: computeEpisodeScriptDigest(scriptText),
          },
        ],
        scenes: [
          {
            ...scene,
            locationAssetId: "asset_scene_dock",
            locationZoneLabel: "露天码头",
          },
        ],
        assets: [
          {
            id: "asset_char_linwan",
            projectId: ws.project.id,
            kind: "character" as const,
            name: "林晚",
            description: "短发黑眼眸女侦探",
            mediaPath: relCharBase,
            mediaSha256: null,
            candidatePaths: [],
            voiceId: null,
            lockedRef: true,
            variants: [
              {
                id: "var_raincoat",
                locked: true,
                label: "雨衣版",
                description: "黑色长雨衣",
                mediaPath: relCharVar,
                mediaSha256: null,
                baseLookDerived: false,
              },
            ],
            updatedAt: new Date().toISOString(),
          },
          {
            id: "asset_scene_dock",
            projectId: ws.project.id,
            kind: "scene" as const,
            name: "旧码头",
            description: "湿滑青石板与铁缆柱",
            mediaPath: relScene,
            mediaSha256: null,
            candidatePaths: [],
            voiceId: null,
            lockedRef: true,
            updatedAt: new Date().toISOString(),
          },
          {
            id: "asset_prop_key",
            projectId: ws.project.id,
            kind: "prop" as const,
            name: "铜钥匙",
            description: "生锈复古长柄钥匙",
            mediaPath: relProp,
            mediaSha256: null,
            candidatePaths: [],
            voiceId: null,
            lockedRef: true,
            updatedAt: new Date().toISOString(),
          },
          {
            id: "asset_svg_ignored",
            projectId: ws.project.id,
            kind: "prop" as const,
            name: "占位图道具",
            description: "不应导出的 SVG",
            mediaPath: "assets/placeholder.svg",
            mediaSha256: null,
            candidatePaths: [],
            voiceId: null,
            lockedRef: true,
            updatedAt: new Date().toISOString(),
          },
        ],
        shots: [
          {
            ...latest.shots[0]!,
            visualPrompt: "林晚在暴雨中停步回头",
            speaker: "林晚",
            dialogue: "那把钥匙不能落到他们手里。",
            audioMode: "tts_dub" as const,
            videoPlanMode: "paid_video" as const,
            characterAssetIds: ["asset_char_linwan"],
            propAssetIds: ["asset_prop_key", "asset_svg_ignored"],
            assetVariantMap: { asset_char_linwan: "var_raincoat" },
            continuityPlan: {
              continuityIn: {
                sceneAssetId: "asset_scene_dock",
                locationZoneLabel: "露天码头",
                excludedZoneLabels: ["雨棚"],
                propHolders: [{ propName: "铜钥匙", holder: "林晚", hand: "right" as const }],
                lights: [{ fixture: "码头灯笼", state: "unlit" as const }],
              },
            },
          },
        ],
      };

      const targetDir = path.join(base, "pack_out");
      const blocked = exportExternalShotPack({ workspace: patched, projectDir: ws.dirPath, episodeId: ep.id, targetDir });
      expect(blocked.ok).toBe(false);
      expect(blocked.message).toContain("占位图道具");
      expect(existsSync(targetDir)).toBe(false);
      // An existing SVG is a placeholder, never a raster slot. A missing locked file above must block.
      writeFileSync(path.join(ws.dirPath, "assets/placeholder.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      const res = exportExternalShotPack({
        workspace: patched,
        projectDir: ws.dirPath,
        episodeId: ep.id,
        targetDir,
      });

      expect(res.ok).toBe(true);
      expect(res.message).toContain("3 张锁定参考资产");
      const refsDir = path.join(res.outputDir!, "参考资产");
      expect(existsSync(refsDir)).toBe(true);
      const refFiles = readdirSync(refsDir).sort();
      expect(refFiles).toHaveLength(3);
      expect(refFiles.some((f) => f.includes("林晚_雨衣版"))).toBe(true);
      expect(refFiles.some((f) => f.includes("旧码头"))).toBe(true);
      expect(refFiles.some((f) => f.includes("铜钥匙"))).toBe(true);
      expect(refFiles.some((f) => f.endsWith(".svg"))).toBe(false);

      const md = readFileSync(path.join(res.outputDir!, "提示词总表.md"), "utf8");
      const txt = readFileSync(path.join(res.outputDir!, "提示词总表.txt"), "utf8");
      expect(txt).toContain("@图像2=角色「林晚·雨衣版」");
      const match = () => matchExternalDropWithProvenance({
        workspace: patched, episodeId: ep.id, folderDir: res.outputDir!, filePaths: ["01.mp4"],
      })[0]!;
      expect(match().status).toBe("matched");
      writeFileSync(path.join(ws.dirPath, relCharVar), Buffer.concat([TINY_PNG, Buffer.from("changed")]));
      expect(match().status).toBe("manual_review");
      expect(readFileSync(path.join(refsDir, refFiles.find(f => f.includes("雨衣版"))!))).toEqual(TINY_PNG);
      expect(md).toContain("@图像1=本镜首帧");
      expect(md).toContain("@图像2=角色「林晚·雨衣版」");
      expect(md).toContain("@图像3=场景「旧码头」");
      expect(md).toContain("@图像4=道具「铜钥匙」");
      expect(md).toContain("[连戏与场记]");
      expect(md).toContain("不回雨棚");
      expect(md).toContain("[声画约束] 本镜后期独立配音，请勿让画面人物额外乱张嘴念白");
    } finally {
      store.closeAll();
    }
  });

  it("filters excluded locations, hidden variants and unsafe paths, deduplicates files across shots", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-refs-safety-"));
    tempDirs.push(base);
    const store = new ProjectStore(path.join(base, "ws"));
    try {
      const ws = store.createProject({ name: "跨区", aspectRatio: "16:9" });
      const shot = ws.shots[0]!;
      const scene = ws.scenes[0]!;
      const ep = ws.episodes[0]!;
      for (const name of ["base", "hidden", "zone"]) writeFileSync(path.join(ws.dirPath, "assets", name + ".png"), TINY_PNG);
      writeFileSync(path.join(ws.dirPath, "outside.png"), TINY_PNG);
      writeFileSync(path.join(ws.dirPath, "assets", "invalid.png"), "fake image");
      const common = { projectId: ws.project.id, description: "", mediaSha256: null,
        candidatePaths: [], voiceId: null, lockedRef: true, updatedAt: new Date().toISOString() };
      const patched = {
        ...ws,
        scenes: [{ ...scene, locationAssetId: "zone" }],
        assets: [
          { ...common, id: "actor", kind: "character" as const, name: "林晚", mediaPath: "assets/base.png",
            variants: [{ id: "v", label: "未锁定", mediaPath: "assets/hidden.png", locked: false,
              baseLookDerived: false, description: "", mediaSha256: null }] },
          { ...common, id: "zone", kind: "scene" as const, name: "雨棚", mediaPath: "assets/zone.png" },
          { ...common, id: "outside", kind: "prop" as const, name: "越界", mediaPath: "assets/../outside.png" },
          { ...common, id: "invalid", kind: "prop" as const, name: "非图", mediaPath: "assets/invalid.png" },
        ],
        shots: [0, 1].map(orderIndex => ({
          ...shot, id: "shot-" + orderIndex, orderIndex, visualPrompt: "林晚站在码头", assetVariantMap: { actor: "v" },
          characterAssetIds: ["actor"], propAssetIds: ["outside", "invalid"],
          continuityPlan: { continuityIn: { locationZoneLabel: "码头", excludedZoneLabels: ["雨棚"] } },
        })),
      };
      writeFileSync(path.join(ws.dirPath, "assets", "hidden.png"), Buffer.concat([TINY_PNG, Buffer.from("hidden")]));
      const targetDir = path.join(base, "blocked");
      const blocked = exportExternalShotPack({ workspace: patched, projectDir: ws.dirPath, episodeId: ep.id, targetDir });
      expect(blocked.ok).toBe(false);
      expect(blocked.message).toContain("越界");
      expect(existsSync(targetDir)).toBe(false);
      // Explicitly release the broken lock. Keep the invalid image, excluded zone and hidden variant in the fixture.
      patched.assets.find((asset) => asset.id === "outside")!.lockedRef = false;
      const res = exportExternalShotPack({ workspace: patched, projectDir: ws.dirPath, episodeId: ep.id, targetDir: base });
      expect(res.ok, res.message).toBe(true);
      const refsDir = path.join(res.outputDir!, "参考资产");
      const files = readdirSync(refsDir);
      expect(files).toHaveLength(1);
      expect(files[0]).toBe("角色_林晚.png");
      expect(readFileSync(path.join(refsDir, files[0]!))).toEqual(TINY_PNG);
      const txt = readFileSync(path.join(res.outputDir!, "提示词总表.txt"), "utf8");
      expect(txt.match(/@图像1=角色/g)).toHaveLength(2);
      expect(txt).not.toContain("@图像2");
    } finally {
      store.closeAll();
    }
  });
});
