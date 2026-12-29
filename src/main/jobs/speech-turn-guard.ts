import type { Shot } from "../../shared/types/domain";
import { extractDialogueTurnsFromParagraph, resolveParagraphSpeaker } from "../skills/cast-extractor";
import { splitNovelParagraphs } from "../skills/screenwriter-outline";

const normalize = (text: string) => text.replace(/[\s\p{P}\p{S}]/gu, "");

export function sourceDialogueConflict(
  shot: Pick<Shot, "dialogue" | "speaker" | "sourceSpan">,
  scriptText: string,
  characterNames: string[],
): string | null {
  const span = shot.sourceSpan;
  if (!span || span.paragraphStart !== span.paragraphEnd || !shot.dialogue.trim()) return null;
  const paragraph = splitNovelParagraphs(scriptText)[span.paragraphStart];
  if (!paragraph) return null;
  const source = resolveParagraphSpeaker(paragraph, characterNames);
  if (!source.dialogue || source.speakerStatus !== "confirmed") return null;
  const original = normalize(source.dialogue);
  const current = normalize(shot.dialogue);
  if (source.speaker && shot.speaker.trim() !== source.speaker) {
    return `原文说话人为「${source.speaker}」，与镜头说话人不一致。`;
  }
  if (!current || !original.includes(current)) {
    return "镜头对白与对应原文不同，需核对改编及事实变化。";
  }
  return null;
}

/** The current dispatcher accepts one voice for an entire shot. Never send a known multi-speaker shot through it. */
export function speechTurnBlockingReason(
  shot: Pick<Shot, "dialogue" | "speaker" | "dialogueTurns" | "sourceSpan">,
  scriptText: string,
  characterNames: string[],
  adaptationApproved = false,
  multiTurnDispatch = false,
): string | null {
  const explicit = (shot.dialogueTurns ?? []).filter((turn) => turn.text.trim());
  const conflict =
    multiTurnDispatch && explicit.length > 1
      ? null
      : sourceDialogueConflict(shot, scriptText, characterNames);
  if (conflict && (!adaptationApproved || conflict.startsWith("原文说话人"))) {
    return conflict;
  }
  const names = new Set(
    explicit.map((turn) => turn.speakerAssetId || turn.speaker.trim()).filter(Boolean),
  );
  if (
    !multiTurnDispatch &&
    explicit.length > 1 &&
    (names.size > 1 || explicit.some((turn) => !turn.speaker.trim() && !turn.speakerAssetId))
  ) {
    return "该镜包含多位或未确认的说话人，当前整镜配音不能逐句绑定声线，请先拆分对白并确认角色。";
  }
  if (shot.sourceSpan) {
    const paragraphs = splitNovelParagraphs(scriptText);
    const normalized = shot.dialogue.replace(/[\s\p{P}\p{S}]/gu, "");
    const turns = paragraphs
      .slice(shot.sourceSpan.paragraphStart, shot.sourceSpan.paragraphEnd + 1)
      .flatMap((paragraph) => {
        const quoted = extractDialogueTurnsFromParagraph(paragraph, characterNames);
        if (quoted.length) return quoted;
        const single = resolveParagraphSpeaker(paragraph, characterNames);
        return single.speakerStatus === "confirmed" && single.speaker && single.dialogue
          ? [{ speaker: single.speaker, speakerAssetId: single.speakerAssetId ?? null, text: single.dialogue }]
          : [];
      })
      .filter(
        (turn) =>
          turn.text &&
          (multiTurnDispatch || normalized.includes(turn.text.replace(/[\s\p{P}\p{S}]/gu, ""))),
      );
    if (multiTurnDispatch && explicit.length > 1 && turns.length === 0 && scriptText.trim()) {
      return "无法从原文确认逐句说话人，请先核对来源。";
    }
    if (multiTurnDispatch && explicit.length > 1 && turns.length === 1) {
      if (explicit.some((turn) => turn.speaker !== turns[0]!.speaker)) {
        return "逐句说话人与原文不一致，请先核对角色。";
      }
      if (
        !normalize(turns[0]!.text).includes(normalize(explicit.map((turn) => turn.text).join(""))) &&
        !adaptationApproved
      ) {
        return "逐句对白与原文不同，请先确认改编。";
      }
    }
    if (
      turns.length > 1 &&
      (multiTurnDispatch || new Set(turns.map((turn) => turn.speaker).filter(Boolean)).size > 1)
    ) {
      if (multiTurnDispatch && explicit.length === turns.length) {
        for (let i = 0; i < turns.length; i++) {
          if (turns[i]!.speaker !== explicit[i]!.speaker) {
            return "逐句说话人与原文不一致，请先核对角色。";
          }
          if (normalize(turns[i]!.text) !== normalize(explicit[i]!.text) && !adaptationApproved) {
            return "逐句对白与原文不同，请先确认改编。";
          }
        }
        return null;
      }
      return "原文包含多位说话人，当前整镜配音不能逐句绑定声线，请先拆分对白并确认角色。";
    }
  }
  return null;
}
