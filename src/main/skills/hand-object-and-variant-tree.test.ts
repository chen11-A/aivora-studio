import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAssetVariantTree,
  collectDescendantVariantIds,
  resolveEffectiveVariantChain,
} from "../../shared/asset-variant-tree";
import { resolveShotAntiDriftRules } from "../../shared/prompt-compiler";
import { analyzeAssetReworkImpact } from "../../shared/rework-impact";
import { recommendPerformanceProfile } from "../../shared/types/performance-sheet";
import { enrichChineseExternalPrompt, prepareExternalPackRefAssets } from "../media/external-pack-refs";
import { injectLockedReferences } from "../providers/ref-image-injector";
import { ProjectStore } from "../storage/project-store";
import { buildOfflinePerformanceSheet } from "./performance-sheet";

const tempDirs: string[] = [];

// Minimal valid 1x1 PNG bytes for raster magic-byte validation
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("v3.2 P1-1 Hand-Object Contact + Visible Text Guard & P1-2 Asset Variant Tree", () => {
  it("recommends hand_object_contact and generates 4-stage physical contact beats without floating props", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-p1-hoi-"));
    tempDirs.push(root);
    const store = new ProjectStore(root);
    try {
      const ws = store.createProject({ name: "晚照书店", aspectRatio: "16:9" });
      const shot = ws.shots[0]!;
      store.updateShot({
        projectId: ws.project.id,
        shotId: shot.id,
        title: "镜 01 · 掀页抽信",
        scale: "特写",
        cameraMove: "固定",
        durationSec: 4,
        visualPrompt: "林晚指尖掀开旧书页，抽出夹在书中的信纸，短暂停顿阅读",
        visibleTextConstraint: "信纸仅露页角无乱码；店外招牌「晚照书店」四字正楷无变形",
      });
      const updated = store.openProject(ws.project.id);
      const target = updated.shots[0]!;

      expect(
        recommendPerformanceProfile({
          visualPrompt: target.visualPrompt,
          scale: target.scale,
          durationSec: target.durationSec,
          title: target.title,
        }),
      ).toBe("hand_object_contact");

      const sheet = buildOfflinePerformanceSheet(updated, target, "hand_object_contact");
      expect(sheet.profile).toBe("hand_object_contact");
      expect(sheet.beats.length).toBeGreaterThanOrEqual(4);
      const joinedBeats = sheet.beats.map((b) => `${b.timeRange} ${b.action}`).join(" ");
      expect(joinedBeats).toContain("0.0-");
      expect(joinedBeats).toContain("接触");
      expect(joinedBeats).toContain("联动");
      expect(sheet.keepConstraints.some((c) => c.includes("穿模") || c.includes("悬空") || c.includes("来源"))).toBe(true);

      // Visible Text Guard injected into both compiler anti-drift rules and Chinese external prompt
      const antiDrift = resolveShotAntiDriftRules(updated, target);
      expect(antiDrift.positiveLocks.join(" ")).toContain("晚照书店");
      expect(antiDrift.negativeTokens.some((t) => t.includes("乱码"))).toBe(true);

      const cnExternal = enrichChineseExternalPrompt(updated, target, null, target.visualPrompt, []);
      expect(cnExternal).toContain("[画面文字护栏]");
      expect(cnExternal).toContain("晚照书店");
    } finally {
      store.closeAll();
    }
  });

  it("builds cycle-safe hierarchical variant trees, inherits parent locked media in ref injection, and flags child shots in rework impact", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-p1-tree-"));
    tempDirs.push(root);
    const store = new ProjectStore(root);
    try {
      const ws = store.createProject({ name: "晚照书店·衣橱树", aspectRatio: "16:9" });
      const epId = ws.episodes[0]!.id;
      const scId = ws.scenes[0]!.id;
      const shotWet = ws.shots[0]!;
      const shotWetLocked = store.createShot({ projectId: ws.project.id, episodeId: epId, sceneId: scId });
      const shotParent = store.createShot({ projectId: ws.project.id, episodeId: epId, sceneId: scId });

      const char = store.createAsset({
        projectId: ws.project.id,
        kind: "character",
        name: "林晚",
        description: "二十五岁书店女店主，乌黑低马尾",
      });

      const assetsDir = path.join(ws.dirPath, "assets");
      mkdirSync(assetsDir, { recursive: true });
      const basePng = "assets/linwan-base.png";
      const rainPng = "assets/linwan-rain.png";
      writeFileSync(path.join(ws.dirPath, basePng), TINY_PNG);
      writeFileSync(path.join(ws.dirPath, rainPng), TINY_PNG);

      const variants = [
        {
          id: "var_rain",
          label: "雨夜服装",
          description: "深灰防雨风衣",
          mediaPath: rainPng,
          mediaSha256: null,
          locked: true,
          baseLookDerived: true,
        },
        {
          id: "var_wet",
          label: "进入书店前·湿润",
          description: "肩头与袖口被雨水打湿滴水",
          mediaPath: null,
          mediaSha256: null,
          locked: false,
          baseLookDerived: true,
          parentVariantId: "var_rain",
          stateTags: ["湿润", "雨夜"],
        },
        {
          id: "var_half_dry",
          label: "离开书店时·半干",
          description: "衣领仍微潮但已不再滴水",
          mediaPath: null,
          mediaSha256: null,
          locked: false,
          baseLookDerived: true,
          parentVariantId: "var_rain",
          stateTags: ["半干"],
        },
      ];

      store.updateAsset({
        projectId: ws.project.id,
        assetId: char.id,
        lockedRef: true,
        variants,
      });
      store.withProjectDb(ws.project.id, (db) => {
        db.run("UPDATE assets SET media_path = ? WHERE id = ?", basePng, char.id);
      });

      store.updateShot({
        projectId: ws.project.id,
        shotId: shotParent.id,
        title: "镜 03 · 走廊",
        characterAssetIds: [char.id],
        assetVariantMap: { [char.id]: "var_rain" },
      });
      store.updateShot({
        projectId: ws.project.id,
        shotId: shotWet.id,
        title: "镜 01 · 推门入店",
        characterAssetIds: [char.id],
        assetVariantMap: { [char.id]: "var_wet" },
      });
      store.updateShot({
        projectId: ws.project.id,
        shotId: shotWetLocked.id,
        title: "镜 02 · 已锁定湿衣特写",
        characterAssetIds: [char.id],
        assetVariantMap: { [char.id]: "var_wet" },
        locked: true,
      });

      const current = store.openProject(ws.project.id);
      const currentChar = current.assets.find((a) => a.id === char.id)!;

      // 1. Hierarchical tree + cycle safety
      const tree = buildAssetVariantTree(currentChar.variants ?? []);
      expect(tree).toHaveLength(1);
      expect(tree[0]!.variant.id).toBe("var_rain");
      expect(tree[0]!.children.map((c) => c.variant.id)).toEqual(["var_wet", "var_half_dry"]);

      const cyclicTree = buildAssetVariantTree([
        { id: "a", label: "A", description: "", mediaPath: null, mediaSha256: null, baseLookDerived: true, parentVariantId: "b" },
        { id: "b", label: "B", description: "", mediaPath: null, mediaSha256: null, baseLookDerived: true, parentVariantId: "a" },
      ]);
      expect(cyclicTree).toHaveLength(2);

      // 2. Chain resolution merges ancestor descriptions and inherits locked parent image
      const chain = resolveEffectiveVariantChain(currentChar, "var_wet")!;
      expect(chain.combinedLabel).toBe("雨夜服装 · 进入书店前·湿润");
      expect(chain.combinedDescription).toContain("深灰防雨风衣");
      expect(chain.combinedDescription).toContain("肩头与袖口被雨水打湿滴水");
      expect(chain.effectiveMediaPath).toBe(rainPng);
      expect(chain.inheritedMediaFromLabel).toBe("雨夜服装");
      expect(Array.from(collectDescendantVariantIds(currentChar, "var_rain"))).toEqual(["var_wet", "var_half_dry"]);

      // 3. Ref-image injector surfaces combined chain label & inherits parent locked media into actual orderedReferenceItems
      const wetShotObj = current.shots.find((s) => s.id === shotWet.id)!;
      const prepared = injectLockedReferences(current, current.dirPath, wetShotObj);
      expect(prepared.injectedRefs[0]?.name).toBe("林晚（雨夜服装 · 进入书店前·湿润）");
      expect(prepared.injectedRefs[0]?.mediaPath).toBe(rainPng);
      expect(prepared.orderedReferenceItems[0]?.mediaPath).toBe(rainPng);
      expect(prepared.orderedReferenceItems[0]?.label).toBe("林晚（雨夜服装 · 进入书店前·湿润）");
      expect(prepared.finalPrompt).toContain("造型「雨夜服装」：深灰防雨风衣");
      expect(prepared.finalPrompt).toContain("造型「进入书店前·湿润」：肩头与袖口被雨水打湿滴水");

      // 4. Rework impact propagates from parent costume to child-state shots while protecting locked shots
      const impact = analyzeAssetReworkImpact(current, char.id, "var_rain")!;
      expect(impact.direct.map((i) => i.shot.id)).toContain(shotParent.id);
      expect(impact.review.map((i) => i.shot.id)).toContain(shotWet.id);
      expect(impact.keepFrozen.map((i) => i.shot.id)).toContain(shotWetLocked.id);

      // 5. External web shot pack inherits parent locked costume image & surfaces combined label
      const packDir = path.join(root, "pack-out");
      const refBundle = prepareExternalPackRefAssets({
        workspace: current,
        projectDir: current.dirPath,
        packOutputDir: packDir,
      });
      const wetPackRefs = refBundle.resolveForShot(wetShotObj, null);
      expect(wetPackRefs.copiedCount).toBe(1);
      expect(wetPackRefs.slotHints[0]).toContain("林晚·雨夜服装 · 进入书店前·湿润");
      expect(wetPackRefs.slotHints[0]).toContain("沿用雨夜服装");
    } finally {
      store.closeAll();
    }
  });
});
