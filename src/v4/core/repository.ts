import {verifyDirectorEvidence} from "../film/feedback";
import { instanceKey } from "./instance";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson, detached } from "./json";
import { schema, observationSchema, speechEvidenceSchema, generatedVoiceSchema, directorDraftSchema, continuityReceiptSchema } from "./repository-schema";
import { DirectorDraftStore } from "./director-draft";
import { ContinuityReceiptStore } from "./continuity-receipts";
import { initialFilm } from "./film-state";
import { verifyRoomCutFiles } from "../film/room-cut-files";
import { initialStage } from "./stage-state";
import { applyJobCommand, initialProduction } from "./production-state";
import { applyMutation, assertText, durableJobOwnsAsset, type Mutation, validateContent } from "./model";
import { resolveManagedMedia, verifyFixedSources, verifyManagedMedia } from "./media";
import { fileDigest, verifyVfrProvenance } from "./provenance";
import { buildStoredObservation, observationAtSnapshot, type StoredObservation, type VisionObservationVerification } from "./observation-state";
import { buildStoredSpeechEvidence, speechEvidenceAtSnapshot, suggestSpeechCue, type SpeechEvidenceBinding, type SpeechLedgerReceipt, type StoredSpeechEvidence } from "./speech-state";
import { isVoiceBindingCurrent, validateGeneratedVoice, type GeneratedVoiceRecord, type GeneratedVoiceCandidate } from "./voice-candidate";
import type { TranscriptionResult } from "../speech-align/adapter";
import type { ObservationBasis, ObservationManifest, ObservationRecord, ObservationResponse } from "../observations/contracts";
import type { AssetVerificationIssue, ProjectAsset, ProjectCommandRequest, ProjectContent, ProjectInput, ProjectSnapshot, TimelineValidator } from "./types";

import {
  PROJECT_DB_FILENAME, SCHEMA_VERSION, APPLICATION_ID, type StateRow, type HistoryRow,
  configureDatabase, bundleTransactions, transaction, assertRevision, ProjectConflictError,
  fingerprint, readState, snapshotFrom,
} from "./repository-state";
export { PROJECT_DB_FILENAME, ProjectConflictError, inspectProjectIdentity } from "./repository-state";
/**
 * Sole v4 project writer. Use createProject/openProject; do not expose this handle to Renderer.
 * The active content, reversible command history, and operation receipt commit together.
 */
export class ProjectRepository<Timeline> {
  constructor(
    readonly projectDir: string,
    private readonly database: DatabaseSync,
    private readonly validateTimeline?: TimelineValidator<Timeline>,
    readonly instance = instanceKey(projectDir),
  ) {}

  private assertInstance(): void {
    if (instanceKey(this.projectDir) !== this.instance) throw Error("工程数据库已替换，停止当前会话。");
  }

  commitAssetBundle<T extends {entityId:string; importedReferences:number}>(revision:number, apply:()=>T): T {
    this.assertInstance();
    if (bundleTransactions.has(this.database)) throw Error("禁止嵌套导入。");
    return transaction(this.database, () => {
      const current = readState(this.database);
      if (current.revision !== revision) throw new ProjectConflictError(revision,current.revision);
      bundleTransactions.add(this.database);
      try {
        const result = apply();
        this.assertInstance();
        return result;
      } finally { bundleTransactions.delete(this.database); }
    });
  }

  dataVersion(): number {
    const row = this.database.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
    return Number(row?.data_version ?? 0);
  }

  continuityReceipts(): ContinuityReceiptStore {
    return new ContinuityReceiptStore(this.database);
  }

  directorDrafts(): DirectorDraftStore {
    return new DirectorDraftStore(this.database, body => transaction(this.database, body));
  }

  snapshot(): ProjectSnapshot<Timeline> {
    this.assertInstance();
    return snapshotFrom<Timeline>(readState(this.database));
  }

  execute(request: ProjectCommandRequest<Timeline>): ProjectSnapshot<Timeline> {
    if (!request || typeof request !== "object" || !request.command || typeof request.command !== "object") {
      throw new Error("工程命令无效。");
    }
    // Only public mutation kinds are accepted at the command boundary. Inverse commands are private.
    if (!["renameProject", "setProjectIntent", "setCharacterVoice", "reorderProjectShots", "editScript", "addEpisode", "addScene", "removeEmptyScene", "addShot", "addAsset", "addAssets", "addImportedAssetCandidate", "replaceTimeline",
      "setFilmOutline", "addDirectorProposal", "adoptDirectorProposal", "addAssetCandidate", "adoptAssetCandidate", "addDirectorRevisionCard",
      "editStudio", "directorDecision", "setSceneStage", "setStageBinding", "addFilmVariant", "selectEpisode", "setEpisodeSubtitles", "setEpisodeOverlay",
      "addShotTake", "applyRoomCut", "adoptWriterDraft", "repairWriterQuotes", "recordWriterResult", "registerShotGroup", "adoptShotTake", "setShotLock", "queueShotJobs", "markShotJobRunning", "finishShotJob"]
      .includes(request.command.type)) throw new Error("未知或不允许的工程命令。");
    const { operationId, expectedRevision, command } = request;
    return this.perform(operationId, expectedRevision, { kind: "execute", expectedRevision, command }, (row) => {
      const content = JSON.parse(row.content) as ProjectContent<Timeline>;
      if(command.type==="directorDecision"||command.type==="addDirectorRevisionCard") verifyDirectorEvidence(command,this.listObservations(),row.revision);
      if (command.type === "queueShotJobs" || command.type === "markShotJobRunning" || command.type === "finishShotJob") {
        if (!applyJobCommand(content, command)) return row.revision;
        validateContent(content, this.validateTimeline);
        if (command.type === "queueShotJobs" && command.controlAssets) {
          for (const asset of command.controlAssets) {
            resolveManagedMedia(this.projectDir, asset); verifyVfrProvenance(this.projectDir, asset);
          }
        }
        if (command.type === "finishShotJob" && command.asset) {
          resolveManagedMedia(this.projectDir, command.asset); verifyVfrProvenance(this.projectDir, command.asset);
        }
        // A workflow completion is not a user edit; keep undo/redo cursor and remote ledger separate.
        this.writeState(row.revision + 1, row.cursor, content);
        return row.revision + 1;
      }
      const forward: Mutation<Timeline> = command.type === "editScript"
        ? { type: "changeScriptRevision", scriptText: command.scriptText, revisionId: randomUUID() } : command;
      const mutation = applyMutation(content, forward);
      if (!mutation.inverse) return row.revision;
      validateContent(mutation.content, this.validateTimeline);
      if (command.type === "applyRoomCut") verifyRoomCutFiles(this.projectDir,mutation.content,command);
      if (command.type === "registerShotGroup") this.verifyGroupSource(mutation.content, command.takes[0]!.assetId, command.sourceSha256);
      if (command.type === "adoptShotTake") {
        const take = mutation.content.production.takes.find((take) => take.id === command.takeId);
        if (take?.group) this.verifyGroupSource(mutation.content, take.assetId, take.group.sourceSha256);
        if(command.fixedWindow) verifyFixedSources(this.projectDir,content,command.takeId);
      }
      if (command.type === "addAsset" || command.type === "addAssets") {
        const existingIds = new Set(content.assets.map((asset) => asset.id));
        for (const asset of mutation.content.assets) if (!existingIds.has(asset.id)) {
          resolveManagedMedia(this.projectDir, asset); verifyVfrProvenance(this.projectDir, asset);
        }
      } else if (command.type === "addImportedAssetCandidate") {
        const canonical = mutation.content.assets.find(asset => asset.id === command.asset.id);
        if (!canonical) throw new Error("图片候选缺少素材登记。");
        resolveManagedMedia(this.projectDir, canonical); verifyVfrProvenance(this.projectDir, canonical);
      }
      // New accepted edits create a history branch. Receipts survive that branch cut.
      this.database.prepare("DELETE FROM history WHERE position > ?").run(row.cursor);
      this.database.prepare("INSERT INTO history(position,forward_json,inverse_json) VALUES(?,?,?)")
        .run(row.cursor + 1, canonicalJson(forward), canonicalJson(mutation.inverse));
      this.writeState(row.revision + 1, row.cursor + 1, mutation.content);
      return row.revision + 1;
    });
  }

  undo(expectedRevision: number, operationId: string): ProjectSnapshot<Timeline> {
    return this.traverseHistory("undo", expectedRevision, operationId);
  }

  redo(expectedRevision: number, operationId: string): ProjectSnapshot<Timeline> {
    return this.traverseHistory("redo", expectedRevision, operationId);
  }

  resolveAssetPath(assetId: string): string {
    const asset = this.snapshot().assets.find((candidate) => candidate.id === assetId);
    if (!asset) throw new Error("素材尚未登记到工程。");
    return resolveManagedMedia(this.projectDir, asset);
  }

  verifyAssets(): Promise<AssetVerificationIssue[]> {
    return verifyManagedMedia(this.projectDir, this.snapshot().assets);
  }

  /**
   * Caller has already verified the approved evidence files. Persist only evidence metadata,
   * not external absolute paths or image bodies. No project revision/history mutation.
   */
  saveObservation(manifest: ObservationManifest, response: ObservationResponse, current: ObservationBasis, verification?: VisionObservationVerification): ObservationRecord {
    return transaction(this.database, () => {
      const snapshot = snapshotFrom<Timeline>(readState(this.database));
      const stored = buildStoredObservation(snapshot, manifest, response, current, verification);
      const observer = stored.record.observer;
      const existing = (observer.kind === "vlm" && observer.requestId
        ? this.database.prepare("SELECT manifest,record FROM observations WHERE json_extract(record,'$.observer.requestId')=?").get(observer.requestId)
        : this.database.prepare("SELECT manifest,record FROM observations WHERE record_id=?").get(stored.record.recordId)
      ) as { manifest: string; record: string } | undefined;
      if (existing) {
        const previous = JSON.parse(existing.record) as ObservationRecord;
        if (existing.manifest !== canonicalJson(stored.manifest) || previous.recordId !== stored.record.recordId) {
          throw new Error("观察记录或请求 ID 已绑定其他证据。");
        }
        return observationAtSnapshot(snapshot, { manifest: JSON.parse(existing.manifest), record: previous }).record;
      }
      this.database.prepare("INSERT INTO observations(record_id,manifest,record) VALUES(?,?,?)")
        .run(stored.record.recordId, canonicalJson(stored.manifest), canonicalJson(stored.record));
      return stored.record;
    });
  }

  listObservations(): StoredObservation[] {
    const snapshot = this.snapshot();
    return this.database.prepare("SELECT manifest,record FROM observations ORDER BY rowid").all()
      .map((row) => observationAtSnapshot(snapshot, {
        manifest: JSON.parse(String(row.manifest)), record: JSON.parse(String(row.record)),
      }));
  }

  /** Backend accepts only adapter result + matching trusted app-global ledger receipt.
   * Store no account, credentials, request audio payload, or billing proof. */
  saveSpeechEvidence(binding: SpeechEvidenceBinding, result: TranscriptionResult, receipt: SpeechLedgerReceipt): StoredSpeechEvidence {
    return transaction(this.database, () => {
      const snapshot = snapshotFrom<Timeline>(readState(this.database));
      const voiceVerified = this.verifySpeechVoice(snapshot, binding);
      const stored = buildStoredSpeechEvidence(snapshot, binding, result, receipt, voiceVerified);
      const existing = this.database.prepare("SELECT stored FROM speech_evidence WHERE request_id=?")
        .get(result.requestId) as { stored: string } | undefined;
      if (existing) {
        const previous = JSON.parse(existing.stored) as StoredSpeechEvidence;
        if (canonicalJson([previous.binding, previous.result]) !== canonicalJson([stored.binding, stored.result])) {
          throw new Error("ASR 请求 ID 已绑定其他回复或原声依据。");
        }
        return speechEvidenceAtSnapshot(snapshot, previous, voiceVerified);
      }
      this.database.prepare("INSERT INTO speech_evidence(request_id,stored) VALUES(?,?)")
        .run(result.requestId, canonicalJson(stored));
      return stored;
    });
  }

  listSpeechEvidence(): StoredSpeechEvidence[] {
    const snapshot = this.snapshot();
    const checked = new Map<string, boolean>();
    return this.database.prepare("SELECT stored FROM speech_evidence ORDER BY rowid").all().map((row) => {
      const stored = JSON.parse(String(row.stored)) as StoredSpeechEvidence;
      const id = stored.binding.voiceAssetId;
      if (!checked.has(id)) checked.set(id, this.verifySpeechVoice(snapshot, stored.binding));
      return speechEvidenceAtSnapshot(snapshot, stored, checked.get(id));
    });
  }

  /** Re-read stored candidate and exact current voice hash before producing a non-writing review suggestion. */
  suggestStoredSpeechCue(recordId: string, selection: { wordIndexes: readonly number[]; characterId: string }) {
    const stored = this.listSpeechEvidence().find((entry) => entry.recordId === recordId);
    if (!stored) throw new Error("ASR 观察记录不存在。");
    return suggestSpeechCue(stored, this.snapshot(), selection);
  }

  /** Backend-only returned candidate + matched app-global receipt. Durable evidence and registered
   * content-addressed source commit together, with no subtitle, selection or timeline mutation. */
  saveGeneratedVoiceCandidate(record: GeneratedVoiceRecord, receipt: SpeechLedgerReceipt): GeneratedVoiceCandidate {
    return transaction(this.database, () => {
      const row = readState(this.database);
      const snapshot = snapshotFrom<Timeline>(row);
      validateGeneratedVoice(snapshot, record, receipt);
      if (!this.verifyGeneratedVoiceFile(record)) throw new Error("配音文件与实际回片摘要不符。");
      const existing = this.database.prepare("SELECT record FROM generated_voice_candidates WHERE request_id=?")
        .get(record.requestId) as { record: string } | undefined;
      if (existing) {
        if (existing.record !== canonicalJson(record)) throw new Error("配音请求 ID 已绑定其他回片。");
        return this.generatedVoiceAtSnapshot(snapshot, record);
      }
      const content = JSON.parse(row.content) as ProjectContent<Timeline>;
      const registered = applyMutation(content, {type:"addAsset",asset:record.asset}).content;
      validateContent(registered, this.validateTimeline);
      this.database.prepare("INSERT INTO generated_voice_candidates(request_id,record) VALUES(?,?)")
        .run(record.requestId,canonicalJson(record));
      this.writeState(row.revision+1,row.cursor,registered);
      return this.generatedVoiceAtSnapshot(snapshotFrom<Timeline>(readState(this.database)),record);
    });
  }

  listGeneratedVoiceCandidates(): GeneratedVoiceCandidate[] {
    const snapshot=this.snapshot();
    return this.database.prepare("SELECT record FROM generated_voice_candidates ORDER BY rowid").all()
      .map(row=>this.generatedVoiceAtSnapshot(snapshot, JSON.parse(String(row.record)) as GeneratedVoiceRecord));
  }

  private verifyGeneratedVoiceFile(record:GeneratedVoiceRecord):boolean {
    try {
      if (record.asset.byteLength>16*1024*1024) return false;
      const bytes=readFileSync(resolveManagedMedia(this.projectDir,record.asset));
      return bytes.length===record.asset.byteLength&&bytes.length>=44&&bytes.toString("ascii",0,4)==="RIFF"&&
        bytes.toString("ascii",8,12)==="WAVE"&&bytes.readUInt32LE(4)+8===bytes.length&&
        createHash("sha256").update(bytes).digest("hex")===record.asset.sha256;
    } catch { return false; }
  }

  private generatedVoiceAtSnapshot(snapshot:ProjectSnapshot<Timeline>,record:GeneratedVoiceRecord):GeneratedVoiceCandidate {
    const registered=snapshot.assets.some(asset=>asset.id===record.asset.id&&asset.sha256===record.asset.sha256&&asset.kind==="audio");
    return {...record,status:isVoiceBindingCurrent(snapshot,record.binding)?"current":"stale",registered,
      verified:this.verifyGeneratedVoiceFile(record),review:"unreviewed"};
  }

  private verifySpeechVoice(snapshot: ProjectSnapshot<Timeline>, binding: SpeechEvidenceBinding): boolean {
    try {
      const asset = snapshot.assets.find((entry) => entry.id === binding.voiceAssetId && entry.kind === "audio");
      if (!asset || asset.sha256 !== binding.voiceSha256 || asset.byteLength !== binding.voiceByteLength ||
          asset.byteLength > 16 * 1024 * 1024) return false;
      const bytes = readFileSync(resolveManagedMedia(this.projectDir, asset));
      return bytes.length === asset.byteLength && bytes.length >= 44 && bytes.toString("ascii", 0, 4) === "RIFF" &&
        bytes.toString("ascii", 8, 12) === "WAVE" && bytes.readUInt32LE(4) + 8 === bytes.length &&
        createHash("sha256").update(bytes).digest("hex") === binding.voiceSha256;
    } catch { return false; }
  }

  close(): void {
    this.database.close();
  }

  private perform(
    operationId: string,
    expectedRevision: number,
    input: unknown,
    change: (row: StateRow) => number,
  ): ProjectSnapshot<Timeline> {
    assertText(operationId, "操作 ID");
    assertRevision(expectedRevision);
    this.assertInstance();
    const digest = fingerprint(input);
    return transaction(this.database, () => {
      const row = readState(this.database);
      const receipt = this.database.prepare("SELECT fingerprint FROM receipts WHERE operation_id = ?")
        .get(operationId);
      if (receipt) {
        if (receipt.fingerprint !== digest) throw new Error("操作 ID 已用于不同请求。");
        // Lost response: never re-execute, and return the current state rather than an old snapshot.
        return snapshotFrom<Timeline>(row);
      }
      if (row.revision !== expectedRevision) {
        throw new ProjectConflictError(expectedRevision, row.revision);
      }
      const revision = change(row);
      this.database.prepare("INSERT INTO receipts(operation_id,fingerprint,accepted_revision) VALUES(?,?,?)")
        .run(operationId, digest, revision);
      return snapshotFrom<Timeline>(readState(this.database));
    });
  }

  private writeState(revision: number, cursor: number, content: ProjectContent<Timeline>): void {
    assertRevision(revision);
    assertRevision(cursor);
    this.database.prepare("UPDATE state SET revision=?,cursor=?,content=? WHERE singleton=1")
      .run(revision, cursor, canonicalJson(content));
  }

  private verifyGroupSource(content: ProjectContent<Timeline>, assetId: string, sha256: string): void {
    const asset = content.assets.find((entry) => entry.id === assetId)!;
    const path = resolveManagedMedia(this.projectDir, asset);
    if (fileDigest(path).sha256 !== sha256) throw new Error("镜头组原始视频内容已变化。");
    verifyVfrProvenance(this.projectDir, asset);
  }


  private traverseHistory(
    direction: "undo" | "redo",
    expectedRevision: number,
    operationId: string,
  ): ProjectSnapshot<Timeline> {
    return this.perform(operationId, expectedRevision, { kind: direction, expectedRevision }, (row) => {
      const position = direction === "undo" ? row.cursor : row.cursor + 1;
      if (position <= 0) throw new Error("没有可撤销的操作。");
      const history = this.database.prepare("SELECT forward_json,inverse_json FROM history WHERE position=?")
        .get(position) as unknown as HistoryRow | undefined;
      if (!history) throw new Error(direction === "undo" ? "撤销历史不完整。" : "没有可重做的操作。");
      const mutation = JSON.parse(
        direction === "undo" ? history.inverse_json : history.forward_json,
      ) as Mutation<Timeline>;
      const content = JSON.parse(row.content) as ProjectContent<Timeline>;
      const result = applyMutation(content, mutation);
      if (!result.inverse) {
        // A later independent successful job may already own all assets of this earlier manual
        // import. Consume exactly that redo step without re-registering/replacing durable bytes.
        const originalInverse = JSON.parse(history.inverse_json) as Mutation<Timeline>;
        const durableIds = originalInverse.type === "removeAsset" && mutation.type === "addAsset" ? [originalInverse.id]
          : originalInverse.type === "removeAssets" && mutation.type === "addAssets" ? originalInverse.ids : [];
        if (direction !== "redo" || !durableIds.length || !durableIds.every((id) =>
          content.assets.some((asset) => asset.id === id) && durableJobOwnsAsset(content, id))) {
          throw new Error("历史命令与当前状态不一致。");
        }
      }
      validateContent(result.content, this.validateTimeline);
      if (mutation.type === "applyRoomCut") verifyRoomCutFiles(this.projectDir,result.content,mutation);
      if (mutation.type === "registerShotGroup") this.verifyGroupSource(result.content, mutation.takes[0]!.assetId, mutation.sourceSha256);
      if (mutation.type === "adoptShotTake") {
        const take = result.content.production.takes.find((take) => take.id === mutation.takeId);
        if (take?.group) this.verifyGroupSource(result.content, take.assetId, take.group.sourceSha256);
        if(mutation.fixedWindow) verifyFixedSources(this.projectDir,content,mutation.takeId);
      }
      // No source file deletion on undo. Recovered/missing media can be diagnosed without corrupting history.
      const nextCursor = direction === "undo" ? row.cursor - 1 : row.cursor + 1;
      this.writeState(row.revision + 1, nextCursor, result.content);
      return row.revision + 1;
    });
  }
}

/** Create only a new directory or an empty selected directory. No old-schema migration. */
export function createProject<Timeline>(
  projectDir: string,
  input: ProjectInput<Timeline>,
  validateTimeline?: TimelineValidator<Timeline>,
): ProjectRepository<Timeline> {
  const content: ProjectContent<Timeline> = detached({
    project: { id: input.projectId ?? randomUUID(), title: input.title, scriptText: input.scriptText ?? "", ...(input.intent ? { intent: input.intent } : {}) },
    episodes: input.episodes ?? [],
    scenes: input.scenes ?? [],
    shots: input.shots ?? [],
    assets: input.assets ?? [],
    timeline: input.timeline,
    film: initialFilm(input.scriptText ?? ""),
    stage: initialStage(),
    production: initialProduction<Timeline>(input.episodes?.[0]?.id),
  });
  validateContent(content, validateTimeline);
  // Initial assets are imported only after project creation; no nonexistent/fake references.
  if (content.assets.length > 0) throw new Error("请先新建工程，再导入真实素材。");
  mkdirSync(projectDir, { recursive: true });
  const root = realpathSync(projectDir);
  if (readdirSync(root).length !== 0) throw new Error("新工程目录必须为空，现有文件未修改。");
  const path = join(root, PROJECT_DB_FILENAME);
  closeSync(openSync(path, "wx"));
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(path);
    configureDatabase(database);
    transaction(database, () => {
      database!.exec(schema);
      database!.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${SCHEMA_VERSION};`);
      database!.prepare("INSERT INTO state(singleton,revision,cursor,content) VALUES(1,0,0,?)")
        .run(canonicalJson(content));
    });
    return new ProjectRepository(root, database, validateTimeline);
  } catch (error) {
    database?.close();
    // Only the exclusively created DB file is ours to remove; no directory or media deletion.
    rmSync(path, { force: true });
    throw error;
  }
}

export function openProject<Timeline>(
  projectDir: string,
  validateTimeline?: TimelineValidator<Timeline>,
  expectedProjectId?: string,
  readOnly = false,
): ProjectRepository<Timeline> {
  const root = realpathSync(projectDir);
  const path = join(root, PROJECT_DB_FILENAME);
  if (!lstatSync(path).isFile()) throw new Error("v4 工程文件无效或指向链接。");
  const openedInstance = instanceKey(root);
  const database = new DatabaseSync(path,{readOnly});
  try {
    const application = database.prepare("PRAGMA application_id;").get();
    const version = database.prepare("PRAGMA user_version;").get();
    if (application?.application_id !== APPLICATION_ID || version?.user_version !== SCHEMA_VERSION) {
      throw new Error("不是受支持的 v4 工程，不执行旧版本迁移。");
    }
    const state = readState(database);
    if (expectedProjectId !== undefined && snapshotFrom<Timeline>(state).project.id !== expectedProjectId) throw Error("工程 ID 不匹配。");
    validateContent(JSON.parse(state.content) as ProjectContent<Timeline>, validateTimeline);
    if (openedInstance !== instanceKey(root)) throw Error("打开期间工程被替换。");
    if (readOnly) return new ProjectRepository(root,database,validateTimeline,openedInstance);
    // SQLite recovers committed WAL state on open. Missing media remains visible for diagnosis.
    configureDatabase(database);
    // Additive evidence table for already valid greenfield v4 projects only; no v3 migration.
    database.exec(observationSchema);
    database.exec(speechEvidenceSchema);
    database.exec(generatedVoiceSchema);
    database.exec(directorDraftSchema);
    database.exec(continuityReceiptSchema);
    return new ProjectRepository(root, database, validateTimeline, openedInstance);
  } catch (error) {
    database.close();
    throw error;
  }
}

/** Optional helper for backend timeline validators: ensure every requested asset exists. */
export function requireAsset(assets: readonly ProjectAsset[], assetId: string): ProjectAsset {
  const asset = assets.find((candidate) => candidate.id === assetId);
  if (!asset) throw new Error(`时间线引用不存在的素材：${assetId}`);
  return asset;
}




