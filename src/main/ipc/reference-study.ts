import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { app, dialog } from "electron";
import {
  studyDraft, studyNoteSchema, studyRequest,
  type StudyEvidence, type StudyNote, type StudyRequest, type StudyResult,
} from "../../shared/reference-study";
import { openStudySource, scanStudySource, StudyError, type LocalStudySource } from "../media/reference-study";
import { projectFileIdentity } from "../storage/project-file-identity";
import type { V33IpcDeps } from "./v33-ipc-deps";

type StudyDeps = Pick<V33IpcDeps, "projects" | "getWindow">;
type Selection = {
  scope: string; token: string; source?: LocalStudySource;
  scan?: { id: string; evidence: StudyEvidence };
};
const maxSize = 4 * 1024 * 1024;
const maxNotes = 20;
const stale = "这条笔记已更改或撤回，请刷新笔记后重试。";

// Keep notes out of the project, project archives, candidate media, prompts and diagnostics.
// A second copy with the same project.id must never inherit the first copy's local notes.
function scopeKey(deps: StudyDeps, projectId: string) {
  const dir = deps.projects.resolveProjectDir(projectId);
  if (!dir || deps.projects.ownsReadOnlyFolder(dir)) throw new StudyError("请先打开正常的作品副本。");
  return createHash("sha256").update(JSON.stringify([projectId, projectFileIdentity(dir)])).digest("hex");
}

function storePath(scope: string) {
  const dir = path.join(app.getPath("userData"), "reference-study-v1");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new StudyError("本机拉片笔记目录不可用。");
  return path.join(dir, scope + ".json");
}

function readNotes(file: string): StudyNote[] {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxSize) throw new StudyError("笔记文件异常，未覆盖原件。");
  const notes = studyNoteSchema.array().max(maxNotes).safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!notes.success) throw new StudyError("笔记格式已变化，未覆盖原件。");
  return notes.data;
}

function writeNotes(file: string, notes: StudyNote[]) {
  const json = JSON.stringify(notes);
  if (notes.length > maxNotes || Buffer.byteLength(json) > maxSize)
    throw new StudyError("本作品的本机笔记已达 20 条或 4 MiB，请先移除不需要的记录。");
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, json, { flag: "wx", mode: 0o600, flush: true });
    renameSync(tmp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      try { unlinkSync(tmp); } catch { /* preserve the prior notes */ }
    }
    throw error;
  }
}

function stored(scope: string, input: Extract<StudyRequest, { action: "draft" | "withdraw" | "remove" | "list" | "save" }>,
  evidence?: StudyEvidence): StudyResult {
  const file = storePath(scope);
  const notes = readNotes(file);
  if (input.action === "list") return { state: "notes", notes, scope };
  if (input.action === "save") {
    if (!evidence) throw new StudyError("请先读取选段。");
    const previous = notes.find(note => note.id === input.existing?.id);
    if (input.existing && (!previous || previous.revision !== input.existing.revision ||
        previous.evidence.sha256 !== evidence.sha256 || previous.evidence.start !== evidence.start ||
        previous.evidence.end !== evidence.end || previous.evidence.audioState !== evidence.audioState ||
        JSON.stringify(previous.evidence.candidates) !== JSON.stringify(evidence.candidates) ||
        JSON.stringify(previous.evidence.times) !== JSON.stringify(evidence.times)))
      throw new StudyError(stale);
    const result = studyNoteSchema.safeParse({
      id: previous?.id ?? randomUUID(), revision: randomUUID(), savedAt: new Date().toISOString(),
      evidence, edit: input.edit,
    });
    if (!result.success) throw new StudyError("笔记与所选帧或声音范围不符，请检查后再保存。");
    const saved = result.data;
    const next = [saved, ...notes.filter(n => n.id !== saved.id)];
    writeNotes(file, next);
    return { state: "notes", notes: next, saved };
  }
  const known = notes.find(note => note.id === input.id && note.revision === input.revision);
  if (!known) throw new StudyError(stale);
  if (input.action === "withdraw") {
    const reset = { ...known, revision: randomUUID(), savedAt: new Date().toISOString(),
      edit: { ...known.edit, confirmed: false } };
    const next = [reset, ...notes.filter(n => n.id !== input.id)];
    writeNotes(file, next);
    return { state: "notes", notes: next };
  }
  if (input.action === "draft") {
    const draft = studyDraft(known.evidence, known.edit);
    if (!known.edit.confirmed || !draft) throw new StudyError("请先复核并确认这条抽象技法。");
    return { state: "draft", draft };
  }
  const remaining = notes.filter(n => n.id !== input.id);
  writeNotes(file, remaining);
  return { state: "notes", notes: remaining };
}

// The path exists only inside this registrar. A renderer can ask the user to pick a file,
// but cannot name an input, pass FFmpeg flags, forge timestamps or set a destination.
export function createReferenceStudyHandler(deps: StudyDeps) {
  let active: Selection | undefined;
  let expiry: NodeJS.Timeout | undefined;
  let busy = false;
  function select(value?: Selection) {
    clearTimeout(expiry);
    active = value;
    // Expire file access independently. An author can still save already measured
    // annotations after a long edit without granting a new read of the source.
    if (value?.source) expiry = setTimeout(() => { value.source = undefined; }, 60 * 60_000).unref();
  }
  return async function handle(raw: StudyRequest): Promise<StudyResult> {
    const parsed = studyRequest.safeParse(raw);
    if (!parsed.success) return { state: "error", message: "本机拉片参数无效，请重新选择。" };
    const input = parsed.data;
    if (input.action === "release") {
      if (active?.token === input.token) select();
      return { state: "released" };
    }
    if (busy) return { state: "error", message: "正在处理另一段参考片，请稍后重试。" };
    busy = true;
    try {
      const scope = scopeKey(deps, input.projectId);
      const check = () => {
        if (scopeKey(deps, input.projectId) !== scope) throw new StudyError("当前作品已变化，请重选。");
      };
      if (input.action === "pick") {
        const win = deps.getWindow();
        if (!win) throw new StudyError("请在桌面端选择参考片。");
        const chosen = await dialog.showOpenDialog(win, {
          title: "选取有权在本机分析的视频 · 只读，不加入作品",
          properties: ["openFile", "dontAddToRecent"],
          filters: [{ name: "本地参考片", extensions: ["mp4", "m4v", "mov", "mkv", "webm"] }],
        });
        const file = chosen.filePaths[0];
        if (chosen.canceled || !file) return { state: "cancelled" };
        check();
        const source = await openStudySource(file, input.expectedSha);
        check();
        const token = randomUUID();
        select({ token, scope, source });
        const { width, height, duration, hasAudio, sha256 } = source;
        return { state: "picked", source: { width, height, duration, hasAudio, token, shortHash: sha256.slice(0, 12) } };
      }
      if (input.action === "save" || input.action === "scan") {
        const selection = active;
        if (!selection || selection.token !== input.token || selection.scope !== scope)
          throw new StudyError("原片选择已失效，请重新选片。");
        select(selection);
        if (input.action === "save") {
          if (!selection.scan || selection.scan.id !== input.scanId) throw new StudyError("选段已变化，请重新分析。");
          return stored(scope, input, selection.scan.evidence);
        }
        if (!selection.source) throw new StudyError("本次选片已超过一小时。请先保存笔记，再重选原片。");
        const scan = await scanStudySource(selection.source, input.start, input.end);
        check();
        if (selection !== active) throw new StudyError("已关闭本次拉片。");
        const { sha256, start, end, times, candidates, audioState } = scan;
        const scanId = randomUUID();
        selection.scan = { id: scanId, evidence: { sha256, start, end, times, candidates, audioState } };
        return { state: "scanned", scanId, scan };
      }
      return stored(scope, input);
    } catch (error) {
      return { state: "error", message: error instanceof StudyError ? error.message :
        "读取或保存失败。请检查原片、磁盘权限和本机媒体引擎，单段最多 60 秒、4096 帧。" };
    } finally {
      busy = false;
    }
  };
}
