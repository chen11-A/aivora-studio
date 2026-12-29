import { invalidDirectorSpeakerNames } from "../speaker-references";
import { type DirectorCharacterDisambiguationIssue, type DirectorProposedShotExtra } from "../../shared/director-v33-types";
import type { Asset } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";
import { stripActionSpeechSuffix } from "./cast-extractor";

/** Any ambiguous name stays unresolved until the author picks an ID. */
export function uniqueCharacterIds(assets: readonly Asset[]): Map<string, string> {
  const ids = new Map<string, string>();
  const seen = new Set<string>();
  for (const asset of assets) {
    if (asset.kind !== "character") continue;
    const name = asset.name.trim();
    if (seen.has(name)) ids.delete(name);
    else ids.set(name, asset.id);
    seen.add(name);
  }
  return ids;
}

function conflictingKinds(proposal: DirectorProposal, assets: Asset[], name: string) {
  return [...new Set([...assets, ...proposal.assets]
    .filter((asset) => asset.kind !== "character" && asset.name.trim() === name)
    .map((asset) => asset.kind))];
}

export type CharacterIdentityValidationContext = {
  explicitCharacterIdsByName?: ReadonlyMap<string, string>;
  approvedNewProvenanceByName?: ReadonlyMap<string, { provenance: string; originalName: string }>;
};

export type CharacterDisambiguationResolutionResult = {
  ok: boolean;
  proposal: DirectorProposal;
  error: string | null;
  remainingIssues: DirectorCharacterDisambiguationIssue[];
  explicitCharacterIdsByName: Map<string, string>;
  approvedNewProvenanceByName: Map<string, { provenance: string; originalName: string }>;
  extraPropNamesByShotIndex: Map<number, string[]>;
};

export function collectProposalCharacterReferences(
  proposal: DirectorProposal,
  candidates: ReadonlyArray<{ kind: string; name: string }>,
): {
  names: string[];
  shotCountByName: Map<string, number>;
  speakerNames: Set<string>;
} {
  const shotCountByName = new Map<string, number>();
  const speakerNames = new Set<string>();
  const orderedNames = new Set<string>();

  for (const item of candidates) {
    if (item.kind === "character" && item.name.trim()) {
      orderedNames.add(item.name.trim());
    }
  }

  for (const sc of proposal.scenes) {
    for (const sh of sc.shots) {
      const seenInShot = new Set<string>();
      for (const rawName of sh.characters) {
        const clean = stripActionSpeechSuffix(rawName).trim();
        if (!clean) continue;
        orderedNames.add(clean);
        seenInShot.add(clean);
      }
      const sp = sh.speaker.trim();
      if (sp && sp !== "旁白") {
        orderedNames.add(sp);
        seenInShot.add(sp);
        speakerNames.add(sp);
      }
      const turns = (sh as DirectorProposedShotExtra).dialogueTurns ?? [];
      for (const turn of turns) {
        const tsp = turn.speaker.trim();
        if (tsp && tsp !== "旁白") {
          orderedNames.add(tsp);
          seenInShot.add(tsp);
          speakerNames.add(tsp);
        }
      }
      for (const name of seenInShot) {
        shotCountByName.set(name, (shotCountByName.get(name) ?? 0) + 1);
      }
    }
  }

  return { names: [...orderedNames], shotCountByName, speakerNames };
}

/** Check provenance and type before any proposal writes or asset creation. */
export function validateDirectorCharacterIdentity(
  proposal: DirectorProposal,
  candidates: ReadonlyArray<{ kind: string; name: string }>,
  assets: Asset[],
  scriptText: string,
  confirmedEpisodeSpeakers: ReadonlySet<string> = new Set(),
  context?: CharacterIdentityValidationContext,
): string | null {
  const { names } = collectProposalCharacterReferences(proposal, candidates);
  for (const name of names) {
    const explicitCharId = context?.explicitCharacterIdsByName?.get(name);
    const hasExplicitValidChar = Boolean(
      explicitCharId &&
        assets.some((a) => a.id === explicitCharId && a.kind === "character" && a.name.trim() === name),
    );
    const hasExplicitNewProvenance = Boolean(context?.approvedNewProvenanceByName?.has(name));

    const matches = assets.filter((a) => a.name.trim() === name);
    const charMatches = matches.filter((a) => a.kind === "character");
    const nonCharMatches = conflictingKinds(proposal, matches, name);

    if (charMatches.length > 1 && !hasExplicitValidChar) {
      return `角色「${name}」存在多个同名角色资产，请先消歧后再采纳。`;
    }
    if (nonCharMatches.length > 0 && !hasExplicitValidChar && !hasExplicitNewProvenance) {
      return `角色「${name}」与已有资产同名，请先消歧后再采纳。`;
    }
    if (
      charMatches.length === 0 &&
      !scriptText.includes(name) &&
      !confirmedEpisodeSpeakers.has(name) &&
      !hasExplicitNewProvenance
    ) {
      return `角色「${name}」缺少独立原文或已确认角色依据，请先由作者确认并创建角色。`;
    }
  }
  for (const name of invalidDirectorSpeakerNames(proposal, assets)) {
    return `说话人「${name || "未署名"}」的角色 ID 无效或不匹配，请先确认。`;
  }
  return null;
}

export function inspectDirectorCharacterIdentities(
  proposal: DirectorProposal,
  assets: Asset[],
  scriptText: string,
  confirmedEpisodeSpeakers: ReadonlySet<string> = new Set(),
  context?: CharacterIdentityValidationContext,
): DirectorCharacterDisambiguationIssue[] {
  const availableCharacters = assets
    .filter((a) => a.kind === "character" && a.name.trim())
    .map((a) => ({ id: a.id, name: a.name.trim() }));
  const { names, shotCountByName, speakerNames } = collectProposalCharacterReferences(
    proposal,
    proposal.assets,
  );
  const issues: DirectorCharacterDisambiguationIssue[] = [];
  const emittedNames = new Set<string>();

  for (const name of names) {
    const explicitCharId = context?.explicitCharacterIdsByName?.get(name);
    const hasExplicitValidChar = Boolean(
      explicitCharId &&
        assets.some((a) => a.id === explicitCharId && a.kind === "character" && a.name.trim() === name),
    );
    const hasExplicitNewProvenance = Boolean(context?.approvedNewProvenanceByName?.has(name));

    const matches = assets.filter((a) => a.name.trim() === name);
    const charMatches = matches.filter((a) => a.kind === "character");
    const nonCharMatches = conflictingKinds(proposal, matches, name);

    const collidingAssets = matches
      .filter((a): a is Asset & { kind: "character" | "scene" | "prop" } =>
        a.kind === "character" || a.kind === "scene" || a.kind === "prop",
      )
      .map((a) => ({ id: a.id, kind: a.kind, name: a.name.trim() }));

    if (nonCharMatches.length > 0 && !hasExplicitValidChar && !hasExplicitNewProvenance) {
      const kindLabels = [
        ...new Set(nonCharMatches.map((kind) => kind === "prop" ? "道具" : kind === "scene" ? "场景" : "音频")),
      ].join("/");
      emittedNames.add(name);
      issues.push({
        name,
        kind: "collides_with_non_character",
        reason: `角色「${name}」与已有${kindLabels}资产同名，请消歧后再采纳。`,
        collidingAssets,
        availableCharacters,
        referencedInShotCount: shotCountByName.get(name) ?? 0,
        usedAsSpeaker: speakerNames.has(name),
      });
      continue;
    }

    if (charMatches.length > 1 && !hasExplicitValidChar) {
      emittedNames.add(name);
      issues.push({
        name,
        kind: "duplicate_character_asset",
        reason: `存在 ${charMatches.length} 个同名角色「${name}」，请明确绑定目标角色 ID。`,
        collidingAssets,
        availableCharacters,
        referencedInShotCount: shotCountByName.get(name) ?? 0,
        usedAsSpeaker: speakerNames.has(name),
      });
      continue;
    }

    if (
      charMatches.length === 0 &&
      !scriptText.includes(name) &&
      !confirmedEpisodeSpeakers.has(name) &&
      !hasExplicitNewProvenance
    ) {
      emittedNames.add(name);
      issues.push({
        name,
        kind: "missing_provenance",
        reason: `角色「${name}」未在原文中出现且非已有角色，缺少独立出处依据。`,
        collidingAssets: [],
        availableCharacters,
        referencedInShotCount: shotCountByName.get(name) ?? 0,
        usedAsSpeaker: speakerNames.has(name),
      });
    }
  }

  for (const sp of invalidDirectorSpeakerNames(proposal, assets)) {
    if (!sp || emittedNames.has(sp)) continue;
    emittedNames.add(sp);
    issues.push({
      name: sp,
      kind: "invalid_speaker_id",
      reason: `说话人「${sp}」绑定的角色 ID 无效或不匹配，请重新绑定或更正。`,
      collidingAssets: [],
      availableCharacters,
      referencedInShotCount: shotCountByName.get(sp) ?? 1,
      usedAsSpeaker: true,
    });
  }

  return issues;
}
