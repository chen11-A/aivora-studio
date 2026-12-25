import { createHash } from "node:crypto";
import type { DirectorProposedAsset, DirectorProposedScene, DirectorProposedShot } from "../../shared/types/jobs";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { ScreenwriterSceneDraft } from "../../shared/types/story-pipeline";

type ChunkResult = { scenes: DirectorProposedScene[]; assets: DirectorProposedAsset[]; providerSummary: string };

export function sceneChunkRequest(input: { projectId: string; episodeId: string; ws: ProjectWorkspace; config: unknown; system: string; draft: ScreenwriterSceneDraft; markedParagraphs: string[]; prompt: string; facts: string; preceding?: DirectorProposedScene }): { prompt: string; cacheKey: string } {
  const { ws, draft } = input;
  const previousCandidate = input.preceding?.shots.at(-1)?.continuityOut;
  const previousConfirmed = ws.shots.filter((shot) => shot.episodeId === input.episodeId && shot.sourceSpan && shot.sourceSpan.paragraphEnd < draft.paragraphStart).sort((a, b) => (a.sourceSpan?.paragraphEnd ?? -1) - (b.sourceSpan?.paragraphEnd ?? -1)).at(-1)?.performanceSheet?.continuityOut;
  const sceneText = input.markedParagraphs.slice(draft.paragraphStart, draft.paragraphEnd + 1).join("\n");
  const relevantAssets = ws.assets.filter((asset) => asset.name && sceneText.includes(asset.name)).map((asset) => ({ kind: asset.kind, name: asset.name, description: asset.description, voiceStyle: asset.voiceProfile?.styleNotes }));
  const context = `\n\n本场出现的作者素材设定：${JSON.stringify(relevantAssets)}\n已确认的上一场末态（仅供核对，不能覆盖作者设定）：${JSON.stringify(previousConfirmed ?? null)}\n上一场模型候选末态（暂定，需按原文核验）：${JSON.stringify(previousCandidate ?? null)}`;
  const prompt = input.prompt + context + input.facts;
  return { prompt, cacheKey: JSON.stringify({ projectId: input.projectId, episodeId: input.episodeId, workspace: ws, config: input.config, system: input.system, prompt }) };
}

export function reusableScenePrefix<T>(chunks: T[], cache: { get: (key: string) => ChunkResult | undefined }, request: (chunk: T, preceding?: DirectorProposedScene) => { cacheKey: string }, validate: (scenes: DirectorProposedScene[]) => void): { count: number; preceding?: DirectorProposedScene } {
  let count = 0, preceding: DirectorProposedScene | undefined;
  for (const chunk of chunks) {
    const cached = cache.get(request(chunk, preceding).cacheKey);
    if (!cached) break;
    validate(cached.scenes); count++; preceding = cached.scenes.at(-1);
  }
  return { count, preceding };
}

export function assertChunkSceneReferences(scenes: DirectorProposedScene[], ws: ProjectWorkspace, episodeId: string): void {
  const sceneIds = new Set(ws.scenes.filter((scene) => scene.episodeId === episodeId).map((scene) => scene.id));
  const assetIds = new Set(ws.assets.filter((asset) => asset.kind === "scene").map((asset) => asset.id));
  const zoneIds = new Set(ws.scenes.map((scene) => scene.locationZoneId).filter(Boolean));
  for (const scene of scenes) {
    if (scene.existingSceneId && !sceneIds.has(scene.existingSceneId)) throw new Error("模型返回了不属于本集的场次 ID，请重新拆镜。");
    if (scene.sceneReferenceAssetIds?.some((id) => !assetIds.has(id))) throw new Error("模型返回了未知场景参考 ID，请重新拆镜。");
    if (scene.locationZoneId && !zoneIds.has(scene.locationZoneId)) throw new Error("模型返回了未知空间区域 ID，请改用区域名称并重新拆镜。");
  }
}

// Session-only: never reuse a result across launches or across a changed request/dependency digest.
export class DirectorSceneChunkCache {
  private readonly entries = new Map<string, ChunkResult>();
  clear(): void { this.entries.clear(); }
  get(input: string): ChunkResult | undefined {
    const value = this.entries.get(createHash("sha256").update(input).digest("hex"));
    return value ? structuredClone(value) : undefined;
  }
  put(input: string, value: ChunkResult): void {
    if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(createHash("sha256").update(input).digest("hex"), structuredClone(value));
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
    return { ...scene, paragraphStart: spans.length ? Math.min(...spans.map((span) => span.paragraphStart)) : range.paragraphStart,
      paragraphEnd: spans.length ? Math.max(...spans.map((span) => span.paragraphEnd)) : range.paragraphEnd, shots };
  });
}
