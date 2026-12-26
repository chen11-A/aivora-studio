import { isRhythmPath } from "../../shared/media-selection";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import { assetSources, outboundLabels, type OutboundKind, type OutboundPolicy } from "../../shared/types/outbound-rights";
import { rowToAsset } from "./media-import";
import type { SqliteDriver } from "./sqlite-driver";

const id = z.string().min(1).max(240);
const kind = z.enum(["text", "image", "video", "audio", "template"]);
const kinds = z.array(kind).max(5);
const rule = z.object({ id, source: z.enum(assetSources), localOnly: z.boolean() }).strict();
const input = z.object({
  projectId: id,
  expectedRevision: z.number().int().nonnegative(),
  change: z.union([
    z.object({ kinds }).strict(),
    z.object({ asset: rule.extend({ updatedAt: z.string().min(1) }) }).strict(),
  ]),
}).strict();
const snapshot = z.object({
  kinds,
  rules: z.array(rule.extend({ fingerprints: z.array(z.string()) })),
});
type Snapshot = z.infer<typeof snapshot>;
type Stored = { revision: number; settings: string; saved_at: string };

function readCurrent(db: SqliteDriver, projectId: string) {
  if (!db.get("SELECT id FROM projects WHERE id = ?", id.parse(projectId))) {
    throw new Error("作品已切换，请重开素材权限。");
  }
  const row = db.get<Stored>(
    "SELECT revision, settings, saved_at FROM outbound_permissions WHERE project_id = ? ORDER BY revision DESC LIMIT 1",
    projectId,
  );
  const policy: Snapshot = row
    ? snapshot.parse(JSON.parse(row.settings))
    : { kinds: Object.keys(outboundLabels) as OutboundKind[], rules: [] };
  return { policy, revision: row?.revision ?? 0, savedAt: row?.saved_at };
}

export function getOutboundPolicy(db: SqliteDriver, projectId: string): OutboundPolicy {
  const { policy, revision, savedAt } = readCurrent(db, projectId);
  return {
    revision, savedAt, kinds: policy.kinds,
    rules: policy.rules.map(({ id, localOnly, source }) => ({ id, localOnly, source })),
  };
}

// Do not store source paths in the audit trail or make a cleanup scan treat them as live files.
function pathToken(value: string) {
  const normalized = posix.normalize(value.replaceAll("\\", "/")).normalize("NFC").toLowerCase();
  return "path:" + createHash("sha256").update(normalized).digest("hex");
}
function assetTokens(row: Record<string, unknown>) {
  const asset = rowToAsset(row);
  const paths = [
    asset.mediaPath, ...asset.candidatePaths, asset.voiceProfile?.refAudioPath,
    ...(asset.variants ?? []).map(v => v.mediaPath), asset.spatialWorld?.worldAssetPath,
    ...(asset.spatialWorld?.candidates ?? []).flatMap(c => [c.mediaPath, c.sourcePath]),
  ];
  const digests = [
    asset.mediaSha256, ...(asset.variants ?? []).map(v => v.mediaSha256),
    ...(asset.spatialWorld?.candidates ?? []).map(c => c.sourceSha256),
  ];
  return [
    ...paths.flatMap(p => p ? [pathToken(p)] : []),
    ...digests.flatMap(d => d ? ["sha:" + d.toLowerCase()] : []),
  ];
}

export function saveOutboundPolicy(db: SqliteDriver, raw: unknown): OutboundPolicy {
  const { projectId, change, expectedRevision } = input.parse(raw);
  return db.transaction(() => {
    const { policy, revision } = readCurrent(db, projectId);
    if (revision !== expectedRevision) throw new Error("素材权限已变化，请重开后再修改。");
    if ("kinds" in change) {
      policy.kinds = [...new Set(change.kinds)];
    } else {
      const { id, updatedAt, source, localOnly } = change.asset;
      const row = db.get<Record<string, unknown>>(
        "SELECT * FROM assets WHERE project_id = ? AND id = ?", projectId, id,
      );
      if (!row || row.updated_at !== updatedAt) throw new Error("素材版本已变，请重新打开后核对。");
      const prev = policy.rules.find(r => r.id === id);
      const fingerprints = localOnly ? [...new Set([...(prev?.fingerprints ?? []), ...assetTokens(row)])] : [];
      policy.rules = policy.rules.filter(r => r.id !== id);
      policy.rules.push({ id, source, localOnly, fingerprints });
    }
    db.run(
      "INSERT INTO outbound_permissions (project_id, revision, settings, saved_at) VALUES (?, ?, ?, ?)",
      projectId, revision + 1, JSON.stringify(policy), new Date().toISOString(),
    );
    return getOutboundPolicy(db, projectId);
  });
}

export type OutboundScope = {
  kinds: OutboundKind[];
  paths?: readonly string[];
  digests?: readonly string[];
  assetIds?: readonly string[];
};

// A policy only limits the normal approval. It never replaces or creates one.
export function assertOutboundRights(db: SqliteDriver, projectId: string, scope: OutboundScope, expectedRevision?: number): number {
  const { policy, revision } = readCurrent(db, projectId);
  if (expectedRevision !== undefined && expectedRevision !== revision) {
    throw new Error("作品外发范围已变化，请重新核对本次输入。");
  }
  if (!scope.kinds.length) throw new Error("未说明发送内容，请重新确认。");
  for (const item of scope.kinds) {
    if (!policy.kinds.includes(item)) throw new Error("本作品已限制" + (outboundLabels[item] ?? "该类素材") + "外发。请在角色与场景的外发范围中核对。");
  }
  const tokens = new Set([
    ...(scope.paths ?? []).filter(Boolean).map(pathToken),
    ...(scope.digests ?? []).filter(Boolean).map(d => "sha:" + d.toLowerCase()),
  ]);
  if (scope.paths?.some(isRhythmPath) || (scope.digests?.length && db.all<{ media_path: string; media_sha256: string }>(
    "SELECT media_path, media_sha256 FROM takes WHERE media_path LIKE 'assets/rhythm-%.svg'",
  ).some(row => isRhythmPath(row.media_path) && tokens.has("sha:" + String(row.media_sha256).toLowerCase())))) {
    throw new Error("节奏占位卡仅供本地预演，不能随请求发送。");
  }
  for (const blocked of policy.rules) {
    if (!blocked.localOnly) continue;
    if (scope.assetIds?.includes(blocked.id)) throw new Error("引用了仅限本机使用的素材，已停止外发。");
    if (!tokens.size) continue;
    const current = db.get<Record<string, unknown>>(
      "SELECT * FROM assets WHERE id = ? AND project_id = ?", blocked.id, projectId,
    );
    if ([...blocked.fingerprints, ...(current ? assetTokens(current) : [])].some(key => tokens.has(key))) {
      throw new Error("引用文件属于仅限本机使用的素材，已停止外发。");
    }
  }
  return revision;
}
