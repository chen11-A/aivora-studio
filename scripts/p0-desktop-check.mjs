import { checkFlowIpc } from "./check-flow-ipc.mjs";
// Run after electron-vite build. No account credentials or external services are used.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import electron from "electron";
import { _electron } from "playwright-core";

const root = resolve("artifacts/checks/p0/desktop");
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, "run-"));
const temp = join(dir, "temp");
mkdirSync(temp);
const workspace = join(dir, "隔离 作品");
const main = resolve("out/main/index.js");
const launcher = join(dir, "hidden.cjs");
writeFileSync(launcher, [
  'const { app, session } = require("electron");',
  'app.on("browser-window-created", (_,win)=>{win.show=win.showInactive=()=>{}; win.webContents.setBackgroundThrottling(false)});',
  'app.whenReady().then(()=>session.defaultSession.webRequest.onBeforeRequest({urls:["http://*/*","https://*/*"]},(_,cb)=>cb({cancel:true})));',
  'globalThis.fetch = async()=>{throw Error("desktop check is offline")};',
  "require(" + JSON.stringify(main) + ");",
].join("\n"));

async function launch() {
  return _electron.launch({
    executablePath: electron, args: [
      "--user-data-dir=" + join(dir, "profile"), "--mute-audio", "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND", launcher,
    ],
    env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp, AIVORA_WORKSPACE_DIR: workspace,
      AIVORA_SMOKE_REPORT: "", AIVORA_SMOKE_VERIFY_EXISTING: "", ELECTRON_RENDERER_URL: "" },
  });
}

const checks = [];
let app;
try {
  app = await launch();
  const page = await app.firstWindow();
  page.setDefaultTimeout(9000);
  await page.getByTestId("home-new-project").first().waitFor();
  const initial = await page.evaluate(async () => {
    const api = window.aivora;
    const projects = await api.listProjects();
    const refused = await api.startMcpServer();
    return { count: projects.length, running: refused.running };
  });
  assert.deepEqual(initial, { count: 0, running: false });
  checks.push("fresh isolated desktop and rejection of unscoped MCP");
  await page.getByTestId("home-new-project").first().click();
  await page.getByTestId("new-project-name").fill("离线验收 晚照书店");
  await page.getByTestId("confirm-create-project").click();
  await page.getByTestId("btn-open-mcp-modal").click();
  const toggle = page.getByTestId("btn-toggle-mcp-server");
  await toggle.click();
  await page.waitForFunction(async () => (await window.aivora.getMcpServerStatus()).running);
  const scoped = await page.evaluate(async () => {
    const api = window.aivora;
    const state = await api.getMcpServerStatus();
    const [project] = await api.listProjects();
    return state.projectId === project.id && !state.allowSharedLibrary && state.host === "127.0.0.1";
  });
  assert.equal(scoped, true);
  await toggle.click();
  await page.waitForFunction(async () => !(await window.aivora.getMcpServerStatus()).running);
  checks.push("desktop action starts one-project MCP without shared library and stops it");
  await checkFlowIpc(app, page, dir);
  checks.push("offline Flow export, guarded pairing, cancellation and one candidate without selection");
  checks.push("stale and locked cuts refused, three segments saved, shared candidate preserves selection and skips lock");
  const shared = await page.evaluate(async () => {
    const api = window.aivora;
    const [{ id: projectId }] = await api.listProjects();
    const asset = await api.createAsset({ projectId, name: "隔离的道具灯", kind: "prop", description: "暖色" });
    const saved = await api.saveAssetToSharedLibrary({ projectId, assetId: asset.id });
    if (!saved.ok) throw Error(saved.message);
    const input = { projectId, sharedAssetId: saved.item.id, targetName: "道具灯副本" };
    const draft = await api.previewSharedAssetImport(input);
    if (!draft.ok || draft.preview.name !== input.targetName) throw Error(draft.message);
    const confirmed = { ...input, approvalId: draft.approvalId };
    const added = await api.v33ImportSharedAssetSafe(confirmed);
    if (!added.ok || !added.importId) throw Error(added.message);
    const duplicate = await api.importSharedAssetToProject(confirmed);
    const undo = await api.v33UndoSharedImport({ projectId, importId: added.importId });
    const current = await api.openProject(projectId);
    return !duplicate.ok && undo.ok && current.assets.some(a => a.id === asset.id)
      && !current.assets.some(a => a.name === input.targetName);
  });
  assert.equal(shared, true);
  checks.push("shared import with reviewed name, blocked replay via legacy IPC, undo keeps source");
  const otherWindow = app.waitForEvent("window", { timeout: 10000 });
  await app.evaluate(async ({ BrowserWindow }, file) => {
    const window = new BrowserWindow({
      show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    await window.loadFile(file, { query: { demo: "1" } });
  }, resolve("out/renderer/index.html"));
  const blocked = await otherWindow;
  blocked.setDefaultTimeout(7000);
  await blocked.getByRole("heading", { name: "无法连接桌面应用" }).waitFor();
  assert.equal(await blocked.getByTestId("home-new-project").count(), 0);
  await Promise.all([
    blocked.waitForEvent("domcontentloaded"),
    blocked.getByRole("button", { name: "重试连接" }).click(),
  ]);
  await blocked.getByRole("alert").waitFor();
  const warning = await blocked.getByRole("alert").innerText();
  assert.match(warning, /编辑已暂停/);
  writeFileSync(join(dir, "bridge-unavailable.txt"), warning);
  await blocked.close();
  checks.push("missing preload with demo=1 blocks edits and reload still blocks");
  await app.close();
  app = await launch();
  const reopened = await app.firstWindow();
  reopened.setDefaultTimeout(9000);
  await reopened.getByText("离线验收 晚照书店", { exact: true }).first().waitFor();
  assert.equal(await reopened.evaluate(async () => (await window.aivora.getMcpServerStatus()).running), false);
  checks.push("second process reopens the saved project and MCP stays stopped");
  assert.equal(await reopened.getByTestId("home-import-archive").count(), 1);
  console.log(JSON.stringify({ ok: true, checks, dir }));
} finally {
  if (app) await app.close();
  writeFileSync(join(dir, "checks.json"), JSON.stringify({ checks }, null, 2));
}
