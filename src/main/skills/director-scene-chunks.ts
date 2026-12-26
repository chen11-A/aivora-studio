import { createHash } from "node:crypto";
import { z } from "zod";
import type { ProjectWorkspace } from "../../shared/types/domain";
import {
  DirectorProposedAssetSchema,
  DirectorProposedSceneSchema,
  type DirectorProposedAsset,
  type DirectorProposedScene,
  type DirectorProposedShot,
} from "../../shared/types/jobs";
import type { ScreenwriterSceneDraft } from "../../shared/types/story-pipeline";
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
  const previousConfirmed = ws.shots
    .filter(
      (shot) =>
        shot.episodeId === input.episodeId &&
        shot.sourceSpan &&
        shot.sourceSpan.paragraphEnd < draft.paragraphStart,
    )
    .sort((a, b) => (a.sourceSpan?.paragraphEnd ?? -1) - (b.sourceSpan?.paragraphEnd ?? -1))
    .at(-1)?.performanceSheet?.continuityOut;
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
  const context = `\n\n本场出现的作者素材设定：${JSON.stringify(relevantAssets)}\n已确认的上一场末态（仅供核对，不能覆盖作者设定）：${JSON.stringify(previousConfirmed ?? null)}\n上一场模型候选末态（暂定，需按原文核验）：${JSON.stringify(previousCandidate ?? null)}`;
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
  const zoneIds = new Set(ws.scenes.map((scene) => scene.locationZoneId).filter(Boolean));
  for (const scene of scenes) {
    if (scene.existingSceneId && !sceneIds.has(scene.existingSceneId)) {
      throw new Error("模型返回了不属于本集的场次 ID，请重新拆镜。");
    }
    if (scene.sceneReferenceAssetIds?.some((id) => !assetIds.has(id))) {
      throw new Error("模型返回了未知场景参考 ID，请重新拆镜。");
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
    const content = JSON.stringify(CachedSceneSchema.parse(result));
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
      paragraphStart: spans.length
        ? Math.min(...spans.map((span) => span.paragraphStart))
        : range.paragraphStart,
      paragraphEnd: spans.length
        ? Math.max(...spans.map((span) => span.paragraphEnd))
        : range.paragraphEnd,
      shots,
    };
  });
}
