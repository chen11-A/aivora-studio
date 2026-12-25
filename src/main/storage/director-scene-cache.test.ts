import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { DirectorProposedSceneSchema } from "../../shared/types/jobs";
import { ProjectStore } from "./project-store";
import { DirectorSceneCache } from "./director-scene-cache";
import { spawn } from "node:child_process";

it("keeps an interrupted dispatch marker across restart and atomically replaces it with a validated result", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "director-cache-"));
  const first = new ProjectStore(root);
  try {
    const ws = first.createProject({ name: "缓存", aspectRatio: "16:9" });
    const id = ws.project.id, episode = ws.episodes[0]!.id;
    first.closeAll();
    const child = spawn(process.execPath, [path.join(process.cwd(), "src/main/storage/__fixtures__/director-cache-crash.mjs"), root, id, episode], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((resolve, reject) => { child.stdout.once("data", (data) => String(data).includes("READY") ? resolve() : reject(new Error(String(data)))); child.once("error", reject); child.once("exit", (code) => reject(new Error(`child exited: ${code}`))); });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill(); await exited;
    const reopened = new ProjectStore(root);
    try {
      const cache = new DirectorSceneCache(reopened, id, episode);
      expect(() => cache.begin("same input")).toThrow("不能自动重发");
      expect(() => cache.begin("changed input")).toThrow("不能自动重发");
      const scene = DirectorProposedSceneSchema.parse({ title: "场", shots: [{ title: "镜", visualPrompt: "画面" }] });
      cache.put("same input", { scenes: [scene], assets: [], providerSummary: "本地模拟" });
      expect(cache.get("same input")?.scenes[0]?.title).toBe("场");
      expect(reopened.withProjectDb(id, (db) => db.get("SELECT input_digest FROM director_scene_attempts"))).toBeUndefined();
    } finally { reopened.closeAll(); }
  } finally { first.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
