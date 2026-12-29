import { createHash } from "node:crypto";
import type { RouteBinding } from "../../shared/types/provider";
import type { GlobalConfigStore } from "../storage/global-store";
import { assertOutboundRights } from "../storage/outbound-rights";
import type { ProjectStore } from "../storage/project-store";

export type OutboundScope = Parameters<typeof assertOutboundRights>[2];
type Connection = Pick<RouteBinding, "source" | "sourceId">;
export type OutboundBinding = Readonly<Connection & {
  projectId: string;
  generation: string;
  revision: number;
}>;

/** Hash sent content only. Credentials and credential-derived values never enter this scope. */
export function textDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The skill registry embeds the selected template in either prompt, depending on the stage. */
export function textOutboundScope(prompts: string[], initial?: OutboundScope): OutboundScope {
  const scope: OutboundScope = initial ? structuredClone(initial) : { kinds: ["text"] };
  if (!scope.kinds.includes("text")) scope.kinds.push("text");
  const digests = new Set<string>(scope.digests ?? []);
  for (const prompt of prompts) {
    digests.add(textDigest(prompt));
    if (!prompt.includes("<user_creative_skill_template ")) continue;
    if (!scope.kinds.includes("template")) scope.kinds.push("template");
    for (const match of prompt.matchAll(/<user_creative_skill_template [^>]*>[\s\S]*?<\/user_creative_skill_template>/g)) {
      digests.add(textDigest(match[0]));
      const header = match[0].slice(0, match[0].indexOf(">"));
      const sourceSha = /\bsha256="([0-9a-f]{64})"/i.exec(header)?.[1];
      if (sourceSha) digests.add(sourceSha.toLowerCase());
    }
  }
  return { ...scope, digests: [...digests] };
}

/** Capture at preview or before the first await, then recheck at the actual dispatch gate. */
export function checkOutboundAccess(
  projects: ProjectStore,
  config: GlobalConfigStore,
  projectId: string,
  connection: Connection,
  scope: OutboundScope,
  approved?: OutboundBinding,
): OutboundBinding {
  const { source, sourceId } = connection;
  const generation = config.identity.generation(source, sourceId);
  if (!generation || (approved && (approved.projectId !== projectId || approved.source !== source ||
      approved.sourceId !== sourceId || approved.generation !== generation))) {
    throw new Error("账号或连接身份已变化，请重新确认。");
  }
  const revision = projects.withProjectDb(projectId, db =>
    assertOutboundRights(db, projectId, scope, approved?.revision),
  );
  if (approved && revision !== approved.revision) throw new Error("素材外发授权已变化，请重新确认。");
  return Object.freeze({ projectId, source, sourceId, generation, revision });
}
