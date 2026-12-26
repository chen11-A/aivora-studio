import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { initialStudyEdit } from "../../shared/reference-study";
import type { ProjectStore } from "../storage/project-store";
import { createReferenceStudyHandler } from "./reference-study";

const mocks = vi.hoisted(() => ({
  userDir: "",
  picker: vi.fn(async () => ({ canceled: false, filePaths: ["private-name.mp4"] })),
}));
vi.mock("electron", () => ({ app: { getPath: () => mocks.userDir }, dialog: { showOpenDialog: mocks.picker } }));
vi.mock("../media/reference-study", () => ({
  StudyError: class extends Error {},
  openStudySource: async (file: string) => ({
    file, width: 64, height: 64, duration: 2, hasAudio: true, sha256: "c".repeat(64),
  }),
  scanStudySource: async () => ({
    sha256: "c".repeat(64), start: 0, end: 2, times: [0, 1], candidates: [1], audioState: "decoded",
    images: ["private-frame", "private-frame"], audio: "private-audio", rms: [0], warning: "", differences: [0, 50],
    metrics: ["private-measurements"], audioDuration: 1.7,
  }),
}));

it("keeps notes outside the project, checks revisions, handles revocation and isolates cold copies", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "reference-notes-"));
  try {
    mocks.userDir = root;
    for (const name of ["original", "cold"]) {
      mkdirSync(path.join(root, name));
      writeFileSync(path.join(root, name, "project.db"), name);
    }
    let name = "original";
    const projects = {
      resolveProjectDir: () => path.join(root, name),
      ownsReadOnlyFolder: () => false,
    } as unknown as ProjectStore;
    const make = () => createReferenceStudyHandler({ projects, getWindow: () => ({} as Electron.BrowserWindow) });
    const handle = make();
    const projectId = "same-id";
    const picked = await handle({ projectId, action: "pick", permitted: true });
    if (picked.state !== "picked") throw new Error("pick failed");
    expect(JSON.stringify(picked)).not.toContain("private-name");
    const { token } = picked.source;
    const scanned = await handle({ projectId, action: "scan", token, start: 0, end: 2 });
    if (scanned.state !== "scanned") throw new Error("scan failed");
    const edit = { ...initialStudyEdit(scanned.scan), technique: "先动作后反应",
      condition: "因果明确", counterexample: "情绪先行", confirmed: true };
    edit.shots[0]!.observation = "只存在笔记的观察";
    edit.shots[0]!.narrative = "只存在笔记的叙事段落";
    edit.marks.push({ kind: "sound", from: 0.6, to: 1.2, note: "本机跨镜标记" });
    expect((await handle({ projectId, action: "save", token, scanId: scanned.scanId,
      edit: { ...edit, metrics: [] } } as unknown as Parameters<typeof handle>[0])).state).toBe("error");
    const saved = await handle({ projectId, action: "save", token, scanId: scanned.scanId, edit });
    if (saved.state !== "notes" || !saved.saved) throw new Error("save failed");
    const key = { projectId, id: saved.saved.id, revision: saved.saved.revision };
    const dir = path.join(root, "reference-study-v1");
    expect(readFileSync(path.join(dir, readdirSync(dir)[0]!), "utf8")).not.toContain("private-");
    expect(readdirSync(path.join(root, name))).toEqual(["project.db"]);
    expect(saved.saved.edit.shots[0]?.narrative).toBe("只存在笔记的叙事段落");
    expect(saved.saved.evidence).not.toHaveProperty("audioDuration");
    const reopened = make();
    const draft = await reopened({ ...key, action: "draft" });
    expect(draft.state).toBe("draft");
    expect(JSON.stringify(draft)).not.toMatch(/只存在笔记|本机跨镜标记|private-|metrics/);
    name = "cold";
    expect(await reopened({ projectId, action: "list" })).toEqual({ state: "notes", notes: [], scope: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect((await handle({ projectId, action: "scan", token, start: 0, end: 2 })).state).toBe("error");
    name = "original";
    const withdrawn = await reopened({ ...key, action: "withdraw" });
    expect(withdrawn.state).toBe("notes");
    expect((await handle({ ...key, action: "draft" })).state).toBe("error");
    expect((await handle({ ...key, action: "remove" })).state).toBe("error");
    await handle({ projectId, action: "release", token });
    expect((await handle({ projectId, action: "scan", token, start: 0, end: 2 })).state).toBe("error");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
