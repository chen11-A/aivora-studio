import { createHash } from "node:crypto";
import { z } from "zod";
import { resolveShotContinuityPlan } from "../../shared/shot-seam-helpers";
import type { ProjectWorkspace, Scene } from "../../shared/types/domain";
import {
  DirectorProposedAssetSchema,
  DirectorProposedSceneSchema,
  type DirectorProposedAsset,
  type DirectorProposedScene,
  type DirectorProposedShot,
} from "../../shared/types/jobs";
import type { ScreenwriterSceneDraft } from "../../shared/types/story-pipeline";
import { safeDiagnostic } from "../storage/private-diagnostics";
import type { ProjectStore } from "../storage/project-store";
import type { SqliteDriver } from "../storage/sqlite-driver";

type ChunkResult = {
  scenes: DirectorProposedScene[];
  assets: DirectorProposedAsset[];
  providerSummary: string;
};

const CachedSceneSchema = z.object({
  scenes: z.array(DirectorProposedSceneSchema).min(1),
  assets: z.array(DirectorProposedAssetSchema),
  providerSummary: z.string(),
  rawReply: z.string().optional(),
  ledgerId: z.string().optional(),
});
export type CachedDirectorScene = z.infer<typeof CachedSceneSchema>;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function sceneChunkRequest(input: {
  projectId: string;
  episodeId: string;
  ws: ProjectWorkspace;
  config: unknown;
  system: string;
  draft: ScreenwriterSceneDraft;
  markedParagraphs: string[];
  prompt: string;
  facts?: string;
  preceding?: DirectorProposedScene;
}): { prompt: string; cacheKey: string } {
  const { ws, draft } = input;
  const previousCandidate = input.preceding?.shots.at(-1)?.continuityOut;
  const saved = ws.scenes.filter((scene) => scene.episodeId === input.episodeId);
  const current = saved.find((scene) => scene.id === draft.id &&
    scene.paragraphStart === draft.paragraphStart && scene.paragraphEnd === draft.paragraphEnd);
  const before = saved.filter((scene) => scene.paragraphEnd < draft.paragraphStart)
    .sort((a, b) => b.paragraphEnd - a.paragraphEnd || b.orderIndex - a.orderIndex)[0];
  const episodeShots = ws.shots.filter((shot) => shot.episodeId === input.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const preceding = episodeShots.filter((shot) => shot.sourceSpan
    ? shot.sourceSpan.paragraphEnd < draft.paragraphStart
    : before && shot.sceneId === before.id).at(-1);
  const previousConfirmed = resolveShotContinuityPlan(preceding)?.continuityOut;
  const currentShots = current ? episodeShots.filter((shot) => shot.sceneId === current.id) : [];
  const boundary = {
    title: draft.title,
    location: draft.locationName,
    savedZone: current?.locationZoneLabel,
    opening: resolveShotContinuityPlan(currentShots[0])?.continuityIn,
    ending: resolveShotContinuityPlan(currentShots.at(-1))?.continuityOut,
    transition: resolveShotContinuityPlan(currentShots[0])?.allowedChanges?.filter((change) => change.kind === "zone_change"),
    preceding: preceding && { scene: saved.find((s) => s.id === preceding.sceneId)?.title, shot: preceding.title },
    candidateScene: input.preceding && {
      title: input.preceding.title, location: input.preceding.locationName, zone: input.preceding.locationZoneLabel,
    },
  };
  const sceneText = input.markedParagraphs
    .slice(draft.paragraphStart, draft.paragraphEnd + 1)
    .join("\n");
  const relevantAssets = ws.assets
    .filter((asset) => asset.name && sceneText.includes(asset.name))
    .map((asset) => ({
      id: asset.id,
      kind: asset.kind,
      name: asset.name,
      description: asset.description,
      voiceStyle: asset.voiceProfile?.styleNotes,
    }));
  const context = `\n\n本场范围与已保存边界（若有，候选场未获确认）：${JSON.stringify(boundary)}\n本场出现的作者素材设定：${JSON.stringify(relevantAssets)}\n上一段已存连戏出态（缺项未知，不能覆盖作者设定）：${JSON.stringify(previousConfirmed ?? null)}\n上一场模型候选末态（暂定，需按原文核验）：${JSON.stringify(previousCandidate ?? null)}`;
  const prompt = `${input.prompt}${context}${input.facts ?? ""}`;
  return {
    prompt,
    cacheKey: JSON.stringify({
      projectId: input.projectId,
      episodeId: input.episodeId,
      workspace: ws,
      config: input.config,
      system: input.system,
      prompt,
    }),
  };
}

export function reusableScenePrefix<T>(
  chunks: T[],
  cache: { get: (key: string) => ChunkResult | undefined },
  request: (chunk: T, preceding?: DirectorProposedScene) => { cacheKey: string },
  validate: (scenes: DirectorProposedScene[]) => void,
): { count: number; preceding?: DirectorProposedScene } {
  let count = 0;
  let preceding: DirectorProposedScene | undefined;
  for (const chunk of chunks) {
    const cached = cache.get(request(chunk, preceding).cacheKey);
    if (!cached) break;
    validate(cached.scenes);
    count++;
    preceding = cached.scenes.at(-1);
  }
  return { count, preceding };
}

export function assertChunkSceneReferences(
  scenes: DirectorProposedScene[],
  ws: ProjectWorkspace,
  episodeId: string,
): void {
  const sceneIds = new Set(
    ws.scenes.filter((scene) => scene.episodeId === episodeId).map((scene) => scene.id),
  );
  const assetIds = new Set(ws.assets.filter((asset) => asset.kind === "scene").map((asset) => asset.id));
  const zoneIds = new Set(ws.scenes.filter((s) => s.episodeId === episodeId).map((scene) => scene.locationZoneId).filter(Boolean));
  for (const scene of scenes) {
    if (scene.existingSceneId && !sceneIds.has(scene.existingSceneId)) {
      throw new Error("模型返回了不属于本集的场次 ID，请重新拆镜。");
    }
    if (scene.sceneReferenceAssetIds?.some((id) => !assetIds.has(id))) {
      throw new Error("模型返回了未知场景参考 ID，请重新拆镜。");
    }
    for (const shot of scene.shots) {
      for (const snapshot of [shot.continuityIn, shot.continuityOut]) {
        if (snapshot?.sceneAssetId && !assetIds.has(snapshot.sceneAssetId)) throw new Error("镜头引用了未知场景素材。");
        if (snapshot?.locationZoneId && !zoneIds.has(snapshot.locationZoneId)) throw new Error("镜头引用了本集以外或未知的区域。");
      }
    }
    if (scene.locationZoneId && !zoneIds.has(scene.locationZoneId)) {
      throw new Error("模型返回了未知空间区域 ID，请改用区域名称并重新拆镜。");
    }
  }
}

// Session-only: never reuse a result across launches or across a changed request/dependency digest.
export class DirectorSceneChunkCache {
  private readonly entries = new Map<string, ChunkResult>();
  clear(): void {
    this.entries.clear();
  }
  get(input: string): ChunkResult | undefined {
    const value = this.entries.get(sha256(input));
    return value ? structuredClone(value) : undefined;
  }
  put(input: string, value: ChunkResult): void {
    if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(sha256(input), structuredClone(value));
  }
}

/** Persistent per-scene cache & attempt guard backed by `director_scene_cache` & `director_scene_attempts`. */
export class DirectorSceneCache {
  constructor(
    private readonly projects: ProjectStore,
    private readonly projectId: string,
    private readonly episodeId: string,
  ) {}

  get(input: string): CachedDirectorScene | undefined {
    return this.projects.withProjectDb(this.projectId, (db) => {
      const row = db.get<{ content_json: string; content_digest: string }>(
        "SELECT content_json, content_digest FROM director_scene_cache WHERE project_id = ? AND episode_id = ? AND input_digest = ?",
        this.projectId,
        this.episodeId,
        sha256(input),
      );
      if (!row) return undefined;
      if (sha256(row.content_json) !== row.content_digest) {
        throw new Error("已保存的分场结果损坏，已阻止自动重发，请先检查工程备份。");
      }
      try {
        return CachedSceneSchema.parse(JSON.parse(row.content_json));
      } catch {
        throw new Error("已保存的分场结果格式无效，已阻止自动重发，请先检查工程备份。");
      }
    });
  }

  put(input: string, result: CachedDirectorScene): void {
    const content = JSON.stringify(CachedSceneSchema.parse({
      ...result, rawReply: result.rawReply && safeDiagnostic(result.rawReply),
    }));
    this.projects.withProjectDb(this.projectId, (db) =>
      db.transaction(() => {
        db.run(
          `INSERT INTO director_scene_cache (project_id, episode_id, input_digest, content_json, content_digest, created_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, episode_id, input_digest) DO UPDATE SET content_json = excluded.content_json, content_digest = excluded.content_digest, created_at = excluded.created_at`,
          this.projectId,
          this.episodeId,
          sha256(input),
          content,
          sha256(content),
          new Date().toISOString(),
        );
        this.finishInDb(db, input);
      }),
    );
  }

  begin(input: string, sceneLabel = "", modelLabel = ""): void {
    this.projects.withProjectDb(this.projectId, (db) => {
      if (
        db.get(
          "SELECT input_digest FROM director_scene_attempts WHERE project_id = ? AND episode_id = ? LIMIT 1",
          this.projectId,
          this.episodeId,
        )
      ) {
        throw new Error("本集有一次分场请求中断，派发和计费状态未知；请先核对账本，不能自动重发。");
      }
      db.run(
        "INSERT INTO director_scene_attempts (project_id, episode_id, input_digest, created_at, scene_label, model_label) VALUES (?, ?, ?, ?, ?, ?)",
        this.projectId,
        this.episodeId,
        sha256(input),
        new Date().toISOString(),
        sceneLabel,
        modelLabel,
      );
    });
  }

  attachLedger(input: string, ledgerId: string): void {
    this.projects.withProjectDb(this.projectId, (db) =>
      db.run(
        "UPDATE director_scene_attempts SET ledger_id = ? WHERE project_id = ? AND episode_id = ? AND input_digest = ?",
        ledgerId,
        this.projectId,
        this.episodeId,
        sha256(input),
      ),
    );
  }

  private finishInDb(db: SqliteDriver, input: string): void {
    db.run(
      "DELETE FROM director_scene_attempts WHERE project_id = ? AND episode_id = ? AND input_digest = ?",
      this.projectId,
      this.episodeId,
      sha256(input),
    );
  }

  finishIfUndispatched(input: string, rejectedBeforeDispatch = false): void {
    this.projects.withProjectDb(this.projectId, (db) =>
      db.transaction(() => {
        const row = db.get<{ status: string; dispatched_to_network: number }>(
          `SELECT l.status, l.dispatched_to_network FROM director_scene_attempts a
           JOIN budget_ledger l ON l.id = a.ledger_id AND l.project_id = a.project_id
           WHERE a.project_id = ? AND a.episode_id = ? AND a.input_digest = ?`,
          this.projectId,
          this.episodeId,
          sha256(input),
        );
        if (rejectedBeforeDispatch && !row) {
          db.run(
            "DELETE FROM director_scene_attempts WHERE project_id = ? AND episode_id = ? AND input_digest = ? AND ledger_id IS NULL",
            this.projectId, this.episodeId, sha256(input),
          );
        }
        if (row?.status === "released" && row.dispatched_to_network === 0) {
          this.finishInDb(db, input);
        }
      }),
    );
  }

  clear(): void {
    this.projects.withProjectDb(this.projectId, (db) =>
      db.run(
        "DELETE FROM director_scene_cache WHERE project_id = ? AND episode_id = ?",
        this.projectId,
        this.episodeId,
      ),
    );
  }
}

export function preserveChunkBoundary(
  scenes: DirectorProposedScene[], draft: ScreenwriterSceneDraft, saved: Scene[],
): DirectorProposedScene[] {
  // One saved scene may legitimately split into several, never copy its ID into each subscene.
  const source = saved.find((s) => s.id === draft.id && s.paragraphStart === draft.paragraphStart && s.paragraphEnd === draft.paragraphEnd);
  if (scenes.length !== 1) return scenes;
  const scene = scenes[0]!;
  if (source && scene.existingSceneId && scene.existingSceneId !== source.id) {
    throw new Error("模型返回的场次与本场边界不一致，请复核原分场。");
  }
  const sameLocation = !scene.locationName || !draft.locationName || scene.locationName === draft.locationName;
  const sameZone = (!scene.locationZoneLabel || !source?.locationZoneLabel || scene.locationZoneLabel === source.locationZoneLabel)
    && (!scene.locationZoneId || scene.locationZoneId === source?.locationZoneId);
  return [{
    ...scene,
    existingSceneId: source?.id ?? scene.existingSceneId,
    paragraphStart: draft.paragraphStart,
    paragraphEnd: draft.paragraphEnd,
    locationName: scene.locationName || draft.locationName,
    ...(source && sameLocation && sameZone ? {
      locationZoneId: scene.locationZoneId ?? source.locationZoneId,
      locationZoneLabel: scene.locationZoneLabel || source.locationZoneLabel,
      sceneReferenceAssetIds: scene.sceneReferenceAssetIds ?? source.sceneReferenceAssetIds,
    } : source ? {
      locationZoneId: scene.locationZoneId ?? null,
      locationZoneLabel: scene.locationZoneLabel ?? "",
      sceneReferenceAssetIds: scene.sceneReferenceAssetIds ?? [],
    } : {}),
  }];
}

export function mergeChunkScenes(
  scenes: DirectorProposedScene[],
  range: { paragraphStart: number; paragraphEnd: number },
  align: (shot: DirectorProposedShot) => DirectorProposedShot,
): DirectorProposedScene[] {
  return scenes.map((scene) => {
    const shots = scene.shots.map(align);
    const spans = shots.map((shot) => shot.sourceSpan).filter((span) => span != null);
    return {
      ...scene,
      paragraphStart: scenes.length > 1 && spans.length
        ? Math.min(...spans.map((span) => span.paragraphStart))
        : range.paragraphStart,
      paragraphEnd: scenes.length > 1 && spans.length
        ? Math.max(...spans.map((span) => span.paragraphEnd))
        : range.paragraphEnd,
      shots,
    };
  });
}
