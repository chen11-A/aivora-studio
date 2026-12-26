import { assertMoveEditable } from "./order-permission";
import { assertSpatialTakeSelectable } from "./spatial-import-origin";
import { saveShotEdit, saveAssetEdit, type GuardedEdit } from "./guarded-edits";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  CreateProjectInputSchema, UpdateEpisodeInputSchema, UpdateProjectSettingsInputSchema,
  type Asset, type AssetKind, type CreateProjectInput, type Episode, type ProjectSummary,
  type ProjectWorkspace, type Shot, type TakeKind, type UpdateAssetInput,
  type UpdateEpisodeInput, type UpdateProjectSettingsInput, type UpdateShotInput,
} from "../../shared/types/domain";
import { sourceAfterEpisodeUpdate } from "../../shared/screenplay-writing";
import { DEMO_SCRIPT_EP1, populateDemoProject, writeCinematicFrameSvg } from "./demo-seed";
import { ExclusiveAssetFileTracker } from "./exclusive-file-staging";
import {
  applyProjectBgmAssetInDb, deleteProjectBgmCandidateInDb, importAssetImageInDb,
  importProjectBgmInDb, importShotTakeInDb, parseCandidatePaths,
  registerProjectBgmCandidateInDb, selectAssetCandidateInDb,
} from "./media-import";
import { exportProjectArchive, importProjectArchive } from "./project-archive";
import { cleanUnreferencedAssetsInProject } from "./project-maintenance";
import { readEpisodeByIdFromDb, readWorkspaceFromDb } from "./project-reader";
import { listWorkspaceProjectSummaries, scanProjectDirectories } from "./project-scanner";
import { initProjectSchema } from "./schema";
import {
  addSyntheticTakeInDb, createShotInDb, deleteShotInDb, moveShotInDb, selectTakeInDb,
} from "./shot-mutations";
import { openSqlite, type SqliteDriver } from "./sqlite-driver";
import { acquireProjectWriteLock } from "./project-write-lock";
import { projectReadOnlyReason } from "./repair-cross-episode-scenes";
import { listQuarantinedAssets, restoreQuarantinedAssets } from "./asset-quarantine";
import { activeGenerationCountForProject } from "../jobs/in-flight-generation";
import { safeFolderSegment } from "./project-folder-name";
import { projectFileIdentity } from "./project-file-identity";
import { describeArchiveIssue, readArchiveReport } from "./archive-report";
import type { AssetCleanupCandidate } from "./asset-cleanup-staging";
export { safeFolderSegment } from "./project-folder-name";
export class ProjectStore {
  private readonly dirByProjectId = new Map<string, string>();
  private readonly openDbs = new Map<string, SqliteDriver>();
  private readonly openDirs = new Map<string, string>();
  private readonly openFileIdentities = new Map<string, string>();
  private readonly readOnlyProjects = new Map<string, string>();
  private readonly writeLocks = new Map<string, () => void>();
  private withWriteLock<T>(id: string, dir: string, work: () => T): T {
    if (!this.writeLocks.has(id)) this.writeLocks.set(id, acquireProjectWriteLock(dir));
    try { return work(); }
    finally {
      // Failed opens and deletions must not lend a stale lock to a restored copy.
      if (!this.openDbs.has(id)) {
        const release = this.writeLocks.get(id);
        this.writeLocks.delete(id);
        release?.();
      }
    }
  }
  constructor(private readonly workspaceRoot: string) {
    mkdirSync(this.workspaceRoot, { recursive: true });
    this.scanProjects();
  }
  getWorkspaceRoot(): string { return this.workspaceRoot; }
  ownsReadOnlyFolder(dir: string): boolean {
    return [...this.readOnlyProjects.keys()].some(id => this.openDirs.get(id) === dir && this.resolveProjectDir(id) === dir);
  }
  resolveProjectDir(projectId: string): string | null {
    this.scanProjects();
    const dir = this.dirByProjectId.get(projectId) ?? null;
    const opened = this.openDirs.get(projectId);
    if (opened && dir !== opened) throw new Error("作品目录冲突或已移动，已停止操作以保护数据");
    if (dir && opened && (this.openFileIdentities.get(projectId) !== projectFileIdentity(dir) ||
        this.openDbs.get(projectId)?.get<{ id: string }>("SELECT id FROM projects LIMIT 1")?.id !== projectId))
      throw new Error("作品数据库文件已被替换或作品 ID 已变化，已停止操作");
    return dir;
  }
  withProjectDb<T>(projectId: string, fn: (db: SqliteDriver, dirPath: string) => T): T {
    const dir = this.resolveProjectDir(projectId);
    if (!dir) throw new Error("找不到指定作品目录");
    return fn(this.getDb(projectId), dir);
  }
  private getDb(projectId: string, writable = true): SqliteDriver {
    const dir = this.resolveProjectDir(projectId);
    if (!dir) throw new Error("找不到作品或存在相同 ID 的多个目录，已停止操作");
    const identity = projectFileIdentity(dir);
    return this.withWriteLock(projectId, dir, () => {
      if (this.resolveProjectDir(projectId) !== dir) throw new Error("作品目录在获取写锁时发生变化，已停止操作");
      const existing = this.openDbs.get(projectId);
      if (existing) {
        if (this.openFileIdentities.get(projectId) !== projectFileIdentity(dir)) throw new Error("作品数据库文件已被替换，已停止操作");
        if (writable && this.readOnlyProjects.has(projectId)) throw new Error(this.readOnlyProjects.get(projectId));
        return existing;
      }
      const probe = openSqlite(join(dir, "project.db"), { readOnly: true });
      let reason: string | null;
      try { reason = projectReadOnlyReason(probe); } finally { probe.close(); }
      if (reason && writable) throw new Error(reason);
      const db = openSqlite(join(dir, "project.db"), { readOnly: !!reason });
      try {
        if (projectFileIdentity(dir) !== identity || db.get<{ id: string }>("SELECT id FROM projects LIMIT 1")?.id !== projectId) {
          throw new Error("数据库身份在打开期间发生变化，已停止迁移");
        }
        if (!reason) initProjectSchema(db, dir);
      } catch (error) {
        db.close();
        throw error;
      }
      this.openDbs.set(projectId, db);
      this.openDirs.set(projectId, dir);
      this.openFileIdentities.set(projectId, identity);
      if (reason) this.readOnlyProjects.set(projectId, reason);
      return db;
    });
  }
  private scanProjects(): void {
    scanProjectDirectories(this.workspaceRoot, this.dirByProjectId, this.openDbs);
  }
  listProjects(): ProjectSummary[] {
    return listWorkspaceProjectSummaries(this.workspaceRoot, this.dirByProjectId, this.openDbs);
  }
  createProject(rawInput: CreateProjectInput): ProjectWorkspace {
    const input = CreateProjectInputSchema.parse(rawInput);
    const id = `prj_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const now = new Date().toISOString();
    const baseFolder = safeFolderSegment(input.name);
    let dirPath = join(this.workspaceRoot, baseFolder);
    for (let suffix = 0; existsSync(dirPath); suffix++) dirPath = join(this.workspaceRoot, `${baseFolder}_${id.slice(-4)}${suffix ? `_${suffix}` : ""}`);
    mkdirSync(join(dirPath, "assets"), { recursive: true });
    mkdirSync(join(dirPath, "exports"), { recursive: true });
    const cover = writeCinematicFrameSvg(dirPath, {
      title: input.name,
      subtitle: "点击进入剧本与分镜创作",
      tag: `${input.aspectRatio} 新建作品`,
      palette: ["#111827", "#1E293B", "#3B82F6"],
      aspectRatio: input.aspectRatio,
    });
    const newFile = openSqlite(join(dirPath, "project.db"));
    newFile.close();
    const db = this.withWriteLock(id, dirPath, () => {
      const connection = openSqlite(join(dirPath, "project.db"));
      try { initProjectSchema(connection); } catch (error) { connection.close(); throw error; }
      this.openDbs.set(id, connection);
      return connection;
    });
    this.openDirs.set(id, dirPath);
    this.openFileIdentities.set(id, projectFileIdentity(dirPath));
    this.dirByProjectId.set(id, dirPath);
    const epId = `ep_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const scId = `sc_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const shotId = `sh_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    db.transaction(() => {
      db.run(
        `INSERT INTO projects (id, name, aspect_ratio, style_preset, cover_asset_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.name,
        input.aspectRatio,
        input.stylePreset || "胶片电影感 · 温暖写实",
        cover.mediaPath,
        now,
        now,
      );
      db.run(
        `INSERT INTO episodes (id, project_id, order_index, title, script_text, source_anchors_json, updated_at, content_mode)
         VALUES (?, ?, 0, '第 1 集', ?, '[]', ?, ?)`,
        epId,
        id,
        input.initialScript ?? "",
        now,
        input.contentMode ?? "legacy",
      );
      db.run(
        `INSERT INTO scenes (id, episode_id, order_index, title, summary) VALUES (?, ?, 0, '第一场 · 开场镜头', '故事开篇场景')`,
        scId,
        epId,
      );
      db.run(
        `INSERT INTO shots (id, scene_id, episode_id, order_index, title, scale, camera_move, duration_sec, visual_prompt, dialogue, speaker, subtitle, selected_image_take_id, updated_at)
         VALUES (?, ?, ?, 0, '镜 01 · 开场定场', '全景', '缓推', 4, ?, '', '', '', ?, ?)`,
        shotId,
        scId,
        epId,
        `${input.name} 开场画面，电影光影构图`,
        takeId,
        now,
      );
      db.run(
        `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, created_at)
         VALUES (?, ?, 'image', 1, ?, ?, ?, '初始画板', 1, ?)`,
        takeId,
        shotId,
        cover.mediaPath,
        cover.mediaSha256,
        `${input.name} 开场画面`,
        now,
      );
    });
    return this.openProject(id);
  }
  openDemoProject(): ProjectWorkspace {
    const created = this.createProject({
      name: "晚照书店 · 练习副本",
      aspectRatio: "16:9",
      stylePreset: "胶片电影感 · 暖金黄昏",
      initialScript: DEMO_SCRIPT_EP1,
    });
    populateDemoProject(this.getDb(created.project.id), created);
    return this.openProject(created.project.id);
  }
  openProject(projectId: string): ProjectWorkspace {
    const dirPath = this.resolveProjectDir(projectId);
    if (!dirPath) throw new Error("作品不存在或目录已移动");
    const workspace = { ...readWorkspaceFromDb(this.getDb(projectId, false), projectId, dirPath), ...readArchiveReport(dirPath) };
    return this.readOnlyProjects.has(projectId) ? { ...workspace, readOnlyReason: this.readOnlyProjects.get(projectId)! } : workspace;
  }
  deleteProject(projectId: string): void {
    const dir = this.resolveProjectDir(projectId);
    if (!dir) throw new Error("找不到作品或存在相同 ID 的多个目录，已停止删除");
    const identity = projectFileIdentity(dir);
    return this.withWriteLock(projectId, dir, () => {
      if (this.resolveProjectDir(projectId) !== dir) throw new Error("作品目录在获取写锁时发生变化，已停止删除");
      const probe = openSqlite(join(dir, "project.db"), { readOnly: true });
      try { const reason = projectReadOnlyReason(probe); if (reason) throw new Error(reason); } finally { probe.close(); }
      if (identity !== projectFileIdentity(dir) || (this.openDbs.has(projectId) && this.openFileIdentities.get(projectId) !== identity)) {
        throw new Error("作品数据库文件已被替换，已停止删除");
      }
      const db = this.openDbs.get(projectId);
      if (db) {
        db.close();
        this.openDbs.delete(projectId);
        this.openDirs.delete(projectId);
        this.openFileIdentities.delete(projectId);
        this.readOnlyProjects.delete(projectId);
      }
      this.dirByProjectId.delete(projectId);
      if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    });
  }
  updateProjectSettings(rawInput: UpdateProjectSettingsInput): ProjectWorkspace {
    const input = UpdateProjectSettingsInputSchema.parse(rawInput);
    const db = this.getDb(input.projectId);
    const now = new Date().toISOString();
    db.transaction(() => {
      const current = db.get<Record<string, unknown>>(`SELECT * FROM projects WHERE id = ?`, input.projectId);
      if (!current) throw new Error("作品不存在");
      if (input.bgmAssetId != null && !db.get("SELECT id FROM assets WHERE id=? AND project_id=? AND kind='music'", input.bgmAssetId, input.projectId)) throw new Error("找不到指定的配乐候选素材");
      db.run(
        `UPDATE projects SET name = ?, aspect_ratio = ?, style_preset = ?, subtitle_style = ?,
         loudness_normalize = ?, bgm_asset_id = ?, bgm_volume_db = ?, updated_at = ? WHERE id = ?`,
        input.name ?? String(current.name),
        input.aspectRatio ?? String(current.aspect_ratio),
        input.stylePreset ?? String(current.style_preset),
        input.subtitleStyle ?? String(current.subtitle_style),
        input.loudnessNormalize === undefined ? Number(current.loudness_normalize) : input.loudnessNormalize ? 1 : 0,
        input.bgmAssetId !== undefined ? input.bgmAssetId : (current.bgm_asset_id as string | null),
        input.bgmVolumeDb ?? Number(current.bgm_volume_db),
        now,
        input.projectId,
      );
    });
    return this.openProject(input.projectId);
  }
  createEpisode(projectId: string, title?: string): Episode {
    const db = this.getDb(projectId);
    const now = new Date().toISOString();
    const count = db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM episodes`)?.c ?? 0;
    const epId = `ep_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const scId = `sc_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const epTitle = title?.trim() || `第 ${Number(count) + 1} 集`;
    db.transaction(() => {
      db.run(
        `INSERT INTO episodes (id, project_id, order_index, title, script_text, source_anchors_json, updated_at, content_mode)
         VALUES (?, ?, ?, ?, '', '[]', ?, 'legacy')`,
        epId,
        projectId,
        Number(count),
        epTitle,
        now,
      );
      db.run(`INSERT INTO scenes (id, episode_id, order_index, title, summary) VALUES (?, ?, 0, '第一场', '')`, scId, epId);
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, projectId);
    });
    return { id: epId, projectId, orderIndex: Number(count), title: epTitle, scriptText: "", contentMode: "legacy" as const, sourceAnchors: [], updatedAt: now };
  }
  updateEpisode(rawInput: UpdateEpisodeInput): Episode {
    const input = UpdateEpisodeInputSchema.parse(rawInput);
    const db = this.getDb(input.projectId);
    const now = new Date().toISOString();
    return db.transaction(() => {
      const row = db.get<Record<string, unknown>>(`SELECT * FROM episodes WHERE id = ?`, input.episodeId);
      if (!row) throw new Error("分集不存在");
      if (input.expectedScriptText !== undefined && input.scriptText === row.script_text && !input.adoptAdaptation &&
          input.title === undefined && input.contentMode === undefined && input.sourceAnchors === undefined) {
        return readEpisodeByIdFromDb(db, input.episodeId)!;
      }
      const source = sourceAfterEpisodeUpdate({
        scriptText: String(row.script_text ?? ""),
        adaptationSourceText: row.adaptation_source_text == null ? null : String(row.adaptation_source_text),
      }, input);
      const nextTitle = input.title ?? String(row.title);
      const nextScript = input.scriptText ?? String(row.script_text ?? "");
      const nextAnchors = input.sourceAnchors ?? JSON.parse(String(row.source_anchors_json ?? "[]"));
      db.run(
        `UPDATE episodes SET title = ?, script_text = ?, adaptation_source_text = ?, source_anchors_json = ?, updated_at = ?, content_mode = ? WHERE id = ?`,
        nextTitle,
        nextScript,
        source,
        JSON.stringify(nextAnchors),
        now,
        input.contentMode ?? String(row.content_mode ?? "legacy"),
        input.episodeId,
      );
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
      const updated = readEpisodeByIdFromDb(db, input.episodeId);
      if (!updated) throw new Error("分集未保存，请重新打开作品。");
      return updated;
    });
  }
  createAsset(
    input: { projectId: string; kind: AssetKind; name: string; description?: string; lightingNotes?: string; voiceId?: string | null },
    options?: { fileTracker?: ExclusiveAssetFileTracker },
  ): Asset {
    const db = this.getDb(input.projectId);
    const dir = this.resolveProjectDir(input.projectId)!;
    const now = new Date().toISOString();
    const id = `ast_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const proj = db.get<{ aspect_ratio: string }>(`SELECT aspect_ratio FROM projects WHERE id = ?`, input.projectId);
    const ownTracker = !options?.fileTracker;
    const tracker = options?.fileTracker ?? new ExclusiveAssetFileTracker();
    const lightingNotes = input.lightingNotes?.trim() ?? "";
    const card = writeCinematicFrameSvg(dir, {
      title: input.name,
      subtitle: input.description || "待生成参考定妆图",
      tag: input.kind === "character" ? "角色设定" : input.kind === "scene" ? "场景设定" : "道具设定",
      palette: ["#151B26", "#232F44", "#3B82F6"],
      aspectRatio: proj?.aspect_ratio === "9:16" ? "9:16" : "16:9",
    }, tracker);
    try {
      db.transaction(() => {
        db.run(
          `INSERT INTO assets (id, project_id, kind, name, description, lighting_notes, media_path, media_sha256, candidate_paths_json, locked_ref, voice_id, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          id, input.projectId, input.kind, input.name.trim(), input.description?.trim() ?? "", lightingNotes,
          card.mediaPath, card.mediaSha256, JSON.stringify([card.mediaPath]), input.voiceId ?? null, now,
        );
        db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
      });
      if (ownTracker) tracker.commit();
    } catch (err) {
      if (ownTracker) tracker.cleanupOnRollback(db);
      throw err;
    }
    return {
      id, projectId: input.projectId, kind: input.kind, name: input.name.trim(),
      description: input.description?.trim() ?? "", lightingNotes, mediaPath: card.mediaPath,
      mediaSha256: card.mediaSha256, candidatePaths: [card.mediaPath],
      lockedRef: false, voiceId: input.voiceId ?? null, updatedAt: now,
    };
  }
  toggleAssetLock(projectId: string, assetId: string): Asset {
    const db = this.getDb(projectId);
    const now = new Date().toISOString();
    const row = db.get<Record<string, unknown>>(`SELECT * FROM assets WHERE id = ?`, assetId);
    if (!row) throw new Error("资产不存在");
    const nextLocked = Number(row.locked_ref) === 1 ? 0 : 1;
    db.run(`UPDATE assets SET locked_ref = ?, updated_at = ? WHERE id = ?`, nextLocked, now, assetId);
    const mediaPath = row.media_path ? String(row.media_path) : null;
    return {
      id: String(row.id), projectId: String(row.project_id), kind: row.kind as AssetKind,
      name: String(row.name), description: String(row.description ?? ""), lightingNotes: String(row.lighting_notes ?? ""),
      mediaPath, mediaSha256: row.media_sha256 ? String(row.media_sha256) : null,
      candidatePaths: parseCandidatePaths(row.candidate_paths_json, mediaPath),
      lockedRef: nextLocked === 1, voiceId: row.voice_id ? String(row.voice_id) : null, updatedAt: now,
    };
  }
  createShot(input: { projectId: string; episodeId: string; sceneId: string; beforeShotId?: string | null }): Shot {
    return createShotInDb(this.getDb(input.projectId), input);
  }
  moveShot(input: { projectId: string; shotId: string; direction: "up" | "down" }): ProjectWorkspace {
    assertMoveEditable(this.openProject(input.projectId), input.shotId, input.direction);
    moveShotInDb(this.getDb(input.projectId), input);
    return this.openProject(input.projectId);
  }
  deleteShot(input: { projectId: string; shotId: string }): ProjectWorkspace {
    deleteShotInDb(this.getDb(input.projectId), input);
    return this.openProject(input.projectId);
  }
  updateShot(rawInput: GuardedEdit<UpdateShotInput>): Shot {
    return saveShotEdit(this.getDb(rawInput.projectId), rawInput);
  }

  selectTake(input: { projectId: string; shotId: string; takeId: string; kind: TakeKind; verifiedDurationSec?: number }, audioProbe?: { digest: string; present: boolean }): ProjectWorkspace {
    if (input.kind === "image") assertSpatialTakeSelectable(this.openProject(input.projectId), input.shotId, input.takeId);
    selectTakeInDb(this.getDb(input.projectId), input, undefined, audioProbe);
    return this.openProject(input.projectId);
  }
  addSyntheticTake(input: { projectId: string; shotId: string; kind: TakeKind; label?: string }): ProjectWorkspace {
    const dir = this.resolveProjectDir(input.projectId);
    if (!dir) throw new Error("作品不存在");
    addSyntheticTakeInDb(this.getDb(input.projectId), dir, input);
    return this.openProject(input.projectId);
  }

  updateAsset(rawInput: GuardedEdit<UpdateAssetInput>): Asset {
    return saveAssetEdit(this.getDb(rawInput.projectId), rawInput);
  }
  importAssetImageFromPath(input: { projectId: string; assetId: string; sourceFilePath: string }): Asset {
    const dir = this.resolveProjectDir(input.projectId);
    if (!dir) throw new Error("作品不存在");
    return importAssetImageInDb(this.getDb(input.projectId), dir, input);
  }
  selectAssetCandidate(input: { projectId: string; assetId: string; mediaPath: string }): Asset {
    const dir = this.resolveProjectDir(input.projectId);
    if (!dir) throw new Error("作品不存在");
    return selectAssetCandidateInDb(this.getDb(input.projectId), dir, input);
  }
  importShotTakeFromPath(input: {
    projectId: string;
    shotId: string;
    kind: TakeKind;
    sourceFilePath: string; audioProbe?: { digest: string; present: boolean };
    durationSec?: number | null;
    preserveExistingSelection?: boolean;
    providerInfoLabel?: string;
  }): ProjectWorkspace {
    const dir = this.resolveProjectDir(input.projectId);
    if (!dir) throw new Error("作品不存在");
    importShotTakeInDb(this.getDb(input.projectId), dir, input);
    return this.openProject(input.projectId);
  }

  importProjectBgmFromPath(
    projectId: string,
    sourceFilePath: string,
    meta?: { displayName?: string; description?: string },
  ): ProjectWorkspace {
    const dir = this.resolveProjectDir(projectId);
    if (!dir) throw new Error("作品不存在");
    importProjectBgmInDb(this.getDb(projectId), dir, { projectId, sourceFilePath, ...meta });
    return this.openProject(projectId);
  }
  registerProjectBgmCandidate(input: { projectId: string; name: string; mediaPath: string; mediaSha256: string; description?: string }): { assetId: string; workspace: ProjectWorkspace } {
    const assetId = registerProjectBgmCandidateInDb(this.getDb(input.projectId), input);
    return { assetId, workspace: this.openProject(input.projectId) };
  }
  applyProjectBgmCandidate(projectId: string, assetId: string): ProjectWorkspace {
    applyProjectBgmAssetInDb(this.getDb(projectId), { projectId, assetId });
    return this.openProject(projectId);
  }
  deleteProjectBgmCandidate(projectId: string, assetId: string): ProjectWorkspace {
    deleteProjectBgmCandidateInDb(this.getDb(projectId), { projectId, assetId });
    return this.openProject(projectId);
  }

  cleanUnreferencedAssets(projectId: string, approved?: AssetCleanupCandidate[], previewOnly = false) {
    const dir = this.resolveProjectDir(projectId);
    if (!dir) throw new Error("作品不存在");
    const db = this.getDb(projectId);
    if (activeGenerationCountForProject(projectId) || db.get("SELECT id FROM jobs WHERE status = 'running' LIMIT 1")) {
      throw new Error("作品仍有生成任务运行，请等待结束后再清理素材");
    }
    return cleanUnreferencedAssetsInProject(dir, db, { approved, previewOnly });
  }
  restoreQuarantinedAssets(projectId: string, selected: { batch: string; name: string; sha256: string; fileKey: string }[]): { restored: number; skipped: number } {
    const dir = this.resolveProjectDir(projectId);
    if (!dir) throw new Error("作品不存在");
    this.getDb(projectId);
    if (activeGenerationCountForProject(projectId)) throw new Error("作品仍有生成任务运行，请等待结束后再恢复素材");
    return restoreQuarantinedAssets(dir, selected);
  }
  listQuarantinedAssets(projectId: string): ReturnType<typeof listQuarantinedAssets> {
    const dir = this.resolveProjectDir(projectId);
    if (!dir) throw new Error("作品不存在");
    this.getDb(projectId);
    return listQuarantinedAssets(dir);
  }

  async exportArchiveToPath(projectId: string, outputZipPath: string, options?: { allowDamaged?: boolean; expectedDamage?: string }) {
    const dir = this.resolveProjectDir(projectId);
    if (!dir) throw new Error("作品不存在");
    return exportProjectArchive(this.workspaceRoot, dir, this.getDb(projectId, false), outputZipPath, options);
  }
  async importArchiveFromPath(zipPath: string, options?: Parameters<typeof importProjectArchive>[4]): Promise<ProjectWorkspace> {
    const { projectId, dirPath, issues, rescue } = await importProjectArchive(
      this.workspaceRoot, zipPath, (id) => this.listProjects().some((project) => project.id === id), safeFolderSegment, options,
    );
    this.dirByProjectId.set(projectId, dirPath);
    return { ...this.openProject(projectId), archiveRecoveryWarnings: issues.map(describeArchiveIssue), archiveRescue: rescue };
  }

  closeAll(): void {
    for (const db of this.openDbs.values()) db.close();
    this.openDbs.clear();
    this.openDirs.clear();
    this.openFileIdentities.clear();
    this.readOnlyProjects.clear();
    for (const release of this.writeLocks.values()) release();
    this.writeLocks.clear();
  }
}
