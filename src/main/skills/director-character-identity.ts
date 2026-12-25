import type { Asset } from "../../shared/types/domain";
import type { DirectorProposal } from "../../shared/types/jobs";
import { stripActionSpeechSuffix } from "./cast-extractor";

/** Check provenance and type before any proposal writes or asset creation. */
export function validateDirectorCharacterIdentity(
  proposal: DirectorProposal,
  candidates: ReadonlyArray<{ kind: string; name: string }>,
  assets: Asset[],
  scriptText: string,
  confirmedEpisodeSpeakers: ReadonlySet<string> = new Set(),
): string | null {
  const names = new Set(
    [
      ...candidates.filter((a) => a.kind === "character").map((a) => a.name.trim()),
      ...proposal.scenes.flatMap((sc) =>
        sc.shots.flatMap((sh) => [
          ...sh.characters.map(stripActionSpeechSuffix),
          ...(sh.speaker && sh.speaker !== "旁白" ? [sh.speaker.trim()] : []),
        ]),
      ),
    ].filter(Boolean),
  );
  for (const name of names) {
    const matches = assets.filter((a) => a.name.trim() === name);
    if (
      matches.some((a) => a.kind !== "character") ||
      matches.filter((a) => a.kind === "character").length > 1
    ) {
      return `角色「${name}」与已有资产同名，请先消歧后再采纳。`;
    }
    if (
      !matches.some((a) => a.kind === "character") &&
      !scriptText.includes(name) &&
      !confirmedEpisodeSpeakers.has(name)
    ) {
      return `角色「${name}」缺少独立原文或已确认角色依据，请先由作者确认并创建角色。`;
    }
  }
  for (const sh of proposal.scenes.flatMap((sc) => sc.shots)) {
    if (
      sh.speakerAssetId &&
      !assets.some(
        (a) => a.id === sh.speakerAssetId && a.kind === "character" && a.name.trim() === sh.speaker.trim(),
      )
    ) {
      return `说话人「${sh.speaker}」的角色 ID 无效或不匹配，请先确认。`;
    }
  }
  return null;
}
