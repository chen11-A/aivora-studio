import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { TakeSchema } from "../../shared/types/domain";
import { ShotSpatialBlockingSchema } from "../../shared/types/spatial-stage";
import { GlobalConfigStore } from "../storage/global-store";
import { buildGenerationPlan } from "../jobs/plan-builder";
import { ProjectStore } from "../storage/project-store";
import { performanceContractConflict } from "../../shared/performance-contract";
import { buildOfflinePerformanceSheet, buildPerformanceSheetUserPrompt, runPerformanceSheetProposal } from "./performance-sheet";

it("covers the eleven recorded subject and action counterexamples", () => {
 const rows: [string, boolean, string?][] = [
  ["只拍手和书，指尖先停半拍，再夹住信纸抽出一点。", true],
  ["手部特写，抽出两厘米就停，不要把信全部抽出。", true],
  ["只拍手和书，前两秒不抽信，后两秒夹住信角抽出少许。", true],
  ["只拍手和书，不抽信，只翻页看落款。", true],
  ["林晚低头看信后缓慢抬眼。面部特写，焦点在眼睛。", true],
  ["只拍手和书，夹住信角抽出两厘米。改成只看落款，不抽信。", false],
  ["指尖还没有碰到信纸，信纸已经被她的手指夹起。", false],
  ["全程只拍手和书，不露脸。镜头全程对焦她的双眼。", false],
  ["只拍手和书，不抽出书签，只抽出信纸。", true],
  ["全程只拍手和书，不抽信，只翻页看落款。", false, "夹住信纸抽出两厘米"],
  ["全程只拍手和书，不露脸。指尖轻触信角。", false, "视线先行，锁定双眼，再抬头。"],
 ];
 for (const [visual, allowed, action] of rows) {
  const sheet = action ? { intent: "", openingState: "", beats: [{action}], keepConstraints: [], endingState: "" } : null;
  expect(performanceContractConflict(visual, sheet as never), visual).toEqual(allowed ? null : expect.any(String));
 }
});

it("validates model output and explicit adoption with no external dispatch", async () => {
 const dir = mkdtempSync(path.join(tmpdir(), "aivora-performance-model-")), store = new ProjectStore(dir);
 try {
  const ws = store.createProject({name: "手部", aspectRatio: "16:9"});
  const shot = {...ws.shots[0]!, scale: "特写" as const, visualPrompt: "全程只拍手和书，不露脸。指尖轻触信角。"};
  store.updateShot({projectId: ws.project.id, shotId: shot.id, visualPrompt: shot.visualPrompt, scale: shot.scale});
  const sheet = buildOfflinePerformanceSheet(ws, shot, "micro_closeup");
  expect(buildPerformanceSheetUserPrompt(ws, shot, "micro_closeup")).not.toMatch(/先给开场留白，再按「视线/);
  const bad = {...sheet, beats: [{order: 1, timeRange: "0-4s", action: "视线先行，锁定双眼，再抬头"}]};
  let called = 0;
  const result = await runPerformanceSheetProposal({workspace: store.openProject(ws.project.id), shotId: shot.id, profile: "micro_closeup", hasScriptRouting: true, runTextModel: async req => { called++; expect(req.userPrompt).not.toMatch(/再按「视线/); return {ok: true, rawText: JSON.stringify(bad), providerSummary: "离线模拟"}; }});
  expect(called).toBe(1); expect(result.ok).toBe(false); expect(result.message).toContain("冲突");
  expect(() => store.updateShot({projectId: ws.project.id, shotId: shot.id, performanceSheet: bad})).toThrow(/冲突/);
  expect(store.openProject(ws.project.id).shots.find(s => s.id === shot.id)?.performanceSheet).toBeFalsy();
 } finally {store.closeAll(); rmSync(dir, {recursive: true, force: true});}
});

it("checks the final compiled plan, including pre-existing incompatible sheets, without dispatch", () => {
 const root = mkdtempSync(path.join(tmpdir(), "aivora-performance-plan-")), store = new ProjectStore(path.join(root, "p"));
 const cfg = new GlobalConfigStore(path.join(root, "c"), {isAvailable: () => true, encryptToBase64: s => s, decryptFromBase64: s => s});
 try {
  const ws = store.createProject({name:"计划", aspectRatio:"16:9"}), projectId = ws.project.id, shotId = ws.shots[0]!.id;
  const provider = cfg.saveProvider({name:"仅计划", protocol:"gemini-official", baseUrl:"https://generativelanguage.googleapis.com", models:["gemini-omni-1.2-flash"], apiKey:"offline-test", enabled:true});
  cfg.updateRouting({script:null, image:null, video:{source:"provider",sourceId:provider.id,modelId:"gemini-omni-1.2-flash"}, tts:null});
  const rows: [string, boolean][] = [
   ["只拍手和书，指尖先停半拍，再夹住信纸抽出一点。", true],
   ["手部特写，抽出两厘米就停，不要把信全部抽出。", true],
   ["只拍手和书，前两秒不抽信，后两秒夹住信角抽出少许。", true],
   ["只拍手和书，不抽信，只翻页看落款。", true],
   ["林晚低头看信后缓慢抬眼。面部特写，焦点在眼睛。", true],
   ["只拍手和书，夹住信角抽出两厘米。改成只看落款，不抽信。", false],
   ["指尖还没有碰到信纸，信纸已经被她的手指夹起。", false],
   ["全程只拍手和书，不露脸。镜头全程对焦她的双眼。", false],
   ["只拍手和书，不抽出书签，只抽出信纸。", true],
  ];
  for (const [visual, allowed] of rows) {
   store.updateShot({projectId, shotId, visualPrompt:visual, scale:"特写", nativeAudioEnabled:false});
   const plan = buildGenerationPlan({projects:store, globalConfig:cfg, activeInputHashes:new Set(), input:{projectId, shotId, kind:"video", qualityTier:"draft"}});
   expect(plan.canRun, `${visual}: ${plan.blockingReason}`).toBe(allowed);
  }
  for (const [visual, action] of [
   ["全程只拍手和书，不抽信，只翻页看落款。", "夹住信纸抽出两厘米"],
   ["全程只拍手和书，不露脸。指尖轻触信角。", "视线先行，锁定双眼，再抬头"],
  ]) {
   store.updateShot({projectId, shotId, visualPrompt:visual, performanceSheet:null});
   const current = store.openProject(projectId), shot = current.shots.find(s => s.id === shotId)!;
   const oldSheet = {...buildOfflinePerformanceSheet(current, shot, "micro_closeup"), beats:[{order:1, timeRange:"0-4s", action}]};
   store.withProjectDb(projectId, db => db.run("UPDATE shots SET performance_sheet_json = ? WHERE id = ?", JSON.stringify(oldSheet), shotId));
   const plan = buildGenerationPlan({projects:store, globalConfig:cfg, activeInputHashes:new Set(), input:{projectId, shotId, kind:"video", qualityTier:"draft"}});
   expect(plan.usedPerformanceSheet).toBe(true); expect(plan.canRun).toBe(false); expect(plan.blockingReason).toBeTruthy();
  }
  expect(store.openProject(projectId).jobs).toHaveLength(0);
 } finally {cfg.close(); store.closeAll(); rmSync(root,{recursive:true,force:true});}
});

it("reports spatial motion as a preview, distinguishes its frame, and excludes scene assets from cast", () => {
 const root = mkdtempSync(path.join(tmpdir(), "aivora-performance-space-")), store = new ProjectStore(root);
 try {
  const ws = store.createProject({name:"预演", aspectRatio:"16:9"}), projectId = ws.project.id, original = ws.shots[0]!;
  const actor = store.createAsset({projectId,kind:"character",name:"林晚"}), scene = store.createAsset({projectId,kind:"scene",name:"R34 本地场景"});
  const spatial = ShotSpatialBlockingSchema.parse({cameraStart:{position:[0,1,5],target:[0,1,0]}, cameraEnd:{position:[1.6,1,5],target:[1.6,1,0]}, bakedFirstFramePath:"assets/pre.jpg"});
  const shot = {...original, characterAssetIds:[actor.id,scene.id], selectedImageTakeId:"preview", spatialBlocking:spatial};
  const take = TakeSchema.parse({id:"preview",shotId:shot.id,kind:"image",versionNumber:1,mediaPath:"assets/pre.jpg",providerInfo:"[3D预演垫图]",createdAt:"now"});
  const updated = store.openProject(projectId), prompt = buildPerformanceSheetUserPrompt({...updated, takes:[take]},shot);
  expect(prompt).toContain("空间预演方案"); expect(prompt).toContain("横移");
  expect(prompt).toContain("预演垫图"); expect(prompt).not.toContain("已有真实首帧图");
  const castLine = prompt.split("\n").find(line => line.startsWith("已确认在场角色"));
  expect(castLine).toContain("林晚"); expect(castLine).not.toContain("R34 本地场景");
 } finally {store.closeAll(); rmSync(root,{recursive:true,force:true});}
});
