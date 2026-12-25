import {
  DirectorCharacterResolutionSchema,
  type DirectorCharacterDisambiguationIssue,
  type DirectorCharacterResolution,
  type DirectorProposedShotExtra,
} from "../../shared/director-v33-types";
import type { Asset } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";
import { isValidCanonicalCharacterName, stripActionSpeechSuffix } from "./cast-extractor";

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

function collectProposalCharacterReferences(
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
    const nonCharMatches = matches.filter((a) => a.kind !== "character");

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
  for (const sh of proposal.scenes.flatMap((sc) => sc.shots)) {
    if (
      sh.speakerAssetId &&
      !assets.some(
        (a) =>
          a.id === sh.speakerAssetId &&
          a.kind === "character" &&
          a.name.trim() === sh.speaker.trim(),
      )
    ) {
      return `说话人「${sh.speaker}」的角色 ID 无效或不匹配，请先确认。`;
    }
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
    const nonCharMatches = matches.filter((a) => a.kind !== "character");

    const collidingAssets = matches
      .filter((a): a is Asset & { kind: "character" | "scene" | "prop" } =>
        a.kind === "character" || a.kind === "scene" || a.kind === "prop",
      )
      .map((a) => ({ id: a.id, kind: a.kind, name: a.name.trim() }));

    if (nonCharMatches.length > 0 && !hasExplicitValidChar && !hasExplicitNewProvenance) {
      const kindLabels = [
        ...new Set(nonCharMatches.map((a) => (a.kind === "prop" ? "道具" : "场景"))),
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

  for (const sh of proposal.scenes.flatMap((sc) => sc.shots)) {
    const sp = sh.speaker.trim();
    if (
      sh.speakerAssetId &&
      !assets.some(
        (a) => a.id === sh.speakerAssetId && a.kind === "character" && a.name.trim() === sp,
      ) &&
      sp &&
      !emittedNames.has(sp)
    ) {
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
  }

  return issues;
}

export function resolveDirectorCharacterIdentities(
  proposal: DirectorProposal,
  assets: Asset[],
  scriptText: string,
  confirmedEpisodeSpeakers: ReadonlySet<string>,
  rawResolutions?: Record<string, DirectorCharacterResolution>,
): CharacterDisambiguationResolutionResult {
  const next = structuredClone(proposal);
  const explicitCharacterIdsByName = new Map<string, string>();
  const approvedNewProvenanceByName = new Map<string, { provenance: string; originalName: string }>();
  const extraPropNamesByShotIndex = new Map<number, string[]>();

  const resolutions = rawResolutions ?? {};
  const entries = Object.entries(resolutions);

  for (const [rawKey, rawChoice] of entries) {
    const issueName = rawKey.trim();
    if (!issueName) continue;
    const parsed = DirectorCharacterResolutionSchema.safeParse(rawChoice);
    if (!parsed.success) {
      return {
        ok: false,
        proposal: next,
        error: `角色「${issueName}」的消歧选择不完整，请补全必填项后再校验。`,
        remainingIssues: inspectDirectorCharacterIdentities(next, assets, scriptText, confirmedEpisodeSpeakers),
        explicitCharacterIdsByName,
        approvedNewProvenanceByName,
        extraPropNamesByShotIndex,
      };
    }
    const choice = parsed.data;

    if (choice.action === "bind_existing") {
      const target = assets.find((a) => a.id === choice.targetAssetId && a.kind === "character");
      if (!target) {
        return {
          ok: false,
          proposal: next,
          error: `角色「${issueName}」绑定的已有角色不存在或类型非角色，请重新选择。`,
          remainingIssues: inspectDirectorCharacterIdentities(next, assets, scriptText, confirmedEpisodeSpeakers),
          explicitCharacterIdsByName,
          approvedNewProvenanceByName,
          extraPropNamesByShotIndex,
        };
      }
      const targetName = target.name.trim();
      explicitCharacterIdsByName.set(targetName, target.id);
      next.assets = next.assets.filter(
        (a) => !(a.kind === "character" && a.name.trim() === issueName),
      );
      for (const sc of next.scenes) {
        for (const sh of sc.shots) {
          sh.characters = [
            ...new Set(
              sh.characters.map((c) =>
                stripActionSpeechSuffix(c).trim() === issueName ? targetName : c,
              ),
            ),
          ];
          if (sh.speaker.trim() === issueName) {
            sh.speaker = targetName;
            sh.speakerAssetId = target.id;
            sh.speakerStatus = "confirmed";
          }
          const extra = sh as DirectorProposedShotExtra;
          if (extra.dialogueTurns?.length) {
            extra.dialogueTurns = extra.dialogueTurns.map((turn) =>
              turn.speaker.trim() === issueName
                ? { ...turn, speaker: targetName, speakerAssetId: target.id }
                : turn,
            );
          }
        }
      }
      continue;
    }

    if (choice.action === "create_character") {
      const provenance = choice.provenance.trim();
      if (provenance.length < 2) {
        return {
          ok: false,
          proposal: next,
          error: `新建角色「${issueName}」必须填写至少 2 个字的原文或创作出处。`,
          remainingIssues: inspectDirectorCharacterIdentities(next, assets, scriptText, confirmedEpisodeSpeakers),
          explicitCharacterIdsByName,
          approvedNewProvenanceByName,
          extraPropNamesByShotIndex,
        };
      }
      const effectiveName = (choice.newName?.trim() || issueName).trim();
      if (!isValidCanonicalCharacterName(effectiveName)) {
        return {
          ok: false,
          proposal: next,
          error: `新建角色名「${effectiveName}」不符合规范角色名要求，请修改后重试。`,
          remainingIssues: inspectDirectorCharacterIdentities(next, assets, scriptText, confirmedEpisodeSpeakers),
          explicitCharacterIdsByName,
          approvedNewProvenanceByName,
          extraPropNamesByShotIndex,
        };
      }
      if (assets.some((a) => a.kind === "character" && a.name.trim() === effectiveName)) {
        return {
          ok: false,
          proposal: next,
          error: `角色「${effectiveName}」已存在，请改选「绑定到已有角色」或填写区分后的新名称。`,
          remainingIssues: inspectDirectorCharacterIdentities(next, assets, scriptText, confirmedEpisodeSpeakers),
          explicitCharacterIdsByName,
          approvedNewProvenanceByName,
          extraPropNamesByShotIndex,
        };
      }
      approvedNewProvenanceByName.set(effectiveName, { provenance, originalName: issueName });

      const existingIdx = next.assets.findIndex(
        (a) => a.kind === "character" && a.name.trim() === issueName,
      );
      const provenanceTag = `出处：${provenance}`;
      if (existingIdx >= 0) {
        const prevDesc = next.assets[existingIdx]!.description.trim();
        next.assets[existingIdx] = {
          kind: "character",
          name: effectiveName,
          description: prevDesc
            ? prevDesc.includes(provenanceTag)
              ? prevDesc
              : `${prevDesc}（${provenanceTag}）`
            : provenanceTag,
        };
      } else {
        next.assets.push({
          kind: "character",
          name: effectiveName,
          description: provenanceTag,
        });
      }

      for (const sc of next.scenes) {
        for (const sh of sc.shots) {
          if (effectiveName !== issueName) {
            sh.characters = [
              ...new Set(
                sh.characters.map((c) =>
                  stripActionSpeechSuffix(c).trim() === issueName ? effectiveName : c,
                ),
              ),
            ];
            if (sh.speaker.trim() === issueName) {
              sh.speaker = effectiveName;
              sh.speakerAssetId = null;
            }
            const extra = sh as DirectorProposedShotExtra;
            if (extra.dialogueTurns?.length) {
              extra.dialogueTurns = extra.dialogueTurns.map((turn) =>
                turn.speaker.trim() === issueName
                  ? { ...turn, speaker: effectiveName, speakerAssetId: null }
                  : turn,
              );
            }
          } else if (sh.speaker.trim() === issueName) {
            sh.speakerAssetId = null;
          }
        }
      }
      continue;
    }

    if (choice.action === "reclassify") {
      const targetKind = choice.targetKind;
      next.assets = next.assets.filter(
        (a) => !(a.kind === "character" && a.name.trim() === issueName),
      );
      const alreadyHasTarget =
        next.assets.some((a) => a.kind === targetKind && a.name.trim() === issueName) ||
        assets.some((a) => a.kind === targetKind && a.name.trim() === issueName);
      if (!alreadyHasTarget) {
        next.assets.push({
          kind: targetKind,
          name: issueName,
          description: targetKind === "prop" ? "作者消歧改为道具" : "作者消歧改为场景",
        });
      }
      let flatIdx = 0;
      for (const sc of next.scenes) {
        for (const sh of sc.shots) {
          const hadChar = sh.characters.some((c) => stripActionSpeechSuffix(c).trim() === issueName);
          if (hadChar) {
            sh.characters = sh.characters.filter(
              (c) => stripActionSpeechSuffix(c).trim() !== issueName,
            );
            if (targetKind === "prop") {
              const list = extraPropNamesByShotIndex.get(flatIdx) ?? [];
              if (!list.includes(issueName)) list.push(issueName);
              extraPropNamesByShotIndex.set(flatIdx, list);
            }
          }
          if (sh.speaker.trim() === issueName) {
            sh.speaker = "";
            sh.speakerAssetId = null;
            sh.speakerStatus = sh.dialogue.trim() ? "unconfirmed" : "none";
          }
          const extra = sh as DirectorProposedShotExtra;
          if (extra.dialogueTurns?.length) {
            extra.dialogueTurns = extra.dialogueTurns.map((turn) =>
              turn.speaker.trim() === issueName
                ? { ...turn, speaker: "", speakerAssetId: null }
                : turn,
            );
          }
          flatIdx += 1;
        }
      }
      continue;
    }

    if (choice.action === "remove") {
      next.assets = next.assets.filter(
        (a) => !(a.kind === "character" && a.name.trim() === issueName),
      );
      for (const sc of next.scenes) {
        for (const sh of sc.shots) {
          sh.characters = sh.characters.filter(
            (c) => stripActionSpeechSuffix(c).trim() !== issueName,
          );
          if (sh.speaker.trim() === issueName) {
            sh.speaker = "";
            sh.speakerAssetId = null;
            sh.speakerStatus = sh.dialogue.trim() ? "unconfirmed" : "none";
          }
          const extra = sh as DirectorProposedShotExtra;
          if (extra.dialogueTurns?.length) {
            extra.dialogueTurns = extra.dialogueTurns.map((turn) =>
              turn.speaker.trim() === issueName
                ? { ...turn, speaker: "", speakerAssetId: null }
                : turn,
            );
          }
        }
      }
    }
  }

  const candidateAssets = next.assets.filter((a) =>
    a.kind === "character" ? isValidCanonicalCharacterName(a.name) : a.name.trim().length >= 2,
  );
  const context: CharacterIdentityValidationContext = {
    explicitCharacterIdsByName,
    approvedNewProvenanceByName,
  };
  const error = validateDirectorCharacterIdentity(
    next,
    candidateAssets,
    assets,
    scriptText,
    confirmedEpisodeSpeakers,
    context,
  );
  const remainingIssues = inspectDirectorCharacterIdentities(
    next,
    assets,
    scriptText,
    confirmedEpisodeSpeakers,
    context,
  );

  return {
    ok: error === null && remainingIssues.length === 0,
    proposal: next,
    error: error ?? remainingIssues[0]?.reason ?? null,
    remainingIssues,
    explicitCharacterIdsByName,
    approvedNewProvenanceByName,
    extraPropNamesByShotIndex,
  };
}
