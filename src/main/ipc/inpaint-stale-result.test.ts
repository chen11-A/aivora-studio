import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { V3_IPC_CHANNELS } from "../../shared/types/v3-production";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { registerV3IpcHandlers } from "./register-v3-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: object, input: unknown) => Promise<{ ok: boolean; message: string }>>());
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, fn: never) => handlers.set(name, fn), removeHandler: (name: string) => handlers.delete(name) }, dialog: {} }));

it("keeps a paid inpaint response as a candidate when its source changes in flight", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-inpaint-stale-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  const globalConfig = new GlobalConfigStore(path.join(root, "config"), { isAvailable: () => true, encryptToBase64: (s) => Buffer.from(s).toString("base64"), decryptFromBase64: (s) => Buffer.from(s, "base64").toString() });
  try {
    const ws = projects.createProject({ name: "test", aspectRatio: "16:9" });
    const shotId = ws.shots[0]!.id;
    mkdirSync(path.join(ws.dirPath, "assets"), { recursive: true });
    const image = path.join(ws.dirPath, "assets", "source.png");
    writeFileSync(image, "original");
    projects.withProjectDb(ws.project.id, (db) => {
      db.run("INSERT INTO takes (id, shot_id, kind, version_number, media_path, prompt_snapshot, provider_info, is_selected, created_at) VALUES (?, ?, 'image', 1, 'assets/source.png', '', '', 1, ?)", "source", shotId, new Date().toISOString());
      db.run("UPDATE shots SET selected_image_take_id = ? WHERE id = ?", "source", shotId);
    });
    const provider = globalConfig.saveProvider({ name: "test", protocol: "openai-image", baseUrl: "https://example.test/v1", apiKey: "test", models: ["image"], enabled: true });
    globalConfig.updateRouting({ image: { source: "provider", sourceId: provider.id, modelId: "image" }, video: null, tts: null, script: null });
    let respond!: (response: Response) => void;
    let sent!: () => void;
    const started = new Promise<void>((resolve) => { sent = resolve; });
    const fetcher = vi.fn(() => { sent(); return new Promise<Response>((resolve) => { respond = resolve; }); }) as unknown as typeof fetch;
    registerV3IpcHandlers({ projects, globalConfig, getWindow: () => null, allowedRevealPaths: new Set(), assertAuthorized: () => undefined, fetcher });
    const pending = handlers.get(V3_IPC_CHANNELS.INPAINT_FIRST_FRAME)!({}, { projectId: ws.project.id, shotId, maskPngDataUrl: "aGVsbG8=", prompt: "edit" });
    await started;
    writeFileSync(image, "replacement");
    respond(Response.json({ data: [{ b64_json: Buffer.from("result").toString("base64") }] }));
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.message).toContain("候选");
    const latest = projects.openProject(ws.project.id);
    expect(latest.shots.find((s) => s.id === shotId)?.selectedImageTakeId).toBe("source");
    expect(latest.takes.some((t) => t.shotId === shotId && t.promptSnapshot === "蒙版重绘: edit" && !t.isSelected)).toBe(true);
  } finally { handlers.clear(); projects.closeAll(); globalConfig.close(); rmSync(root, { recursive: true, force: true }); }
});
