import { expect, it } from "vitest";
import { buildOfflineDirectorProposal } from "./director-prompt";
import type { ProposedShotWithTurns } from "./offline-shot-options";

it("keeps a same-paragraph exchange as two ordered speaker turns", () => {
  const proposal = buildOfflineDirectorProposal(
    "双人",
    "第一场 · 门口\n人物：林晚、沈砚\n林晚问：“灯还亮着吗？”沈砚答：“早就灭了。”",
  );
  const shot = proposal.scenes
    .flatMap((scene) => scene.shots)
    .find((item) => (item as ProposedShotWithTurns).dialogueTurns?.length === 2) as
    | ProposedShotWithTurns
    | undefined;
  expect(shot?.dialogueTurns?.map((turn) => [turn.speaker, turn.text])).toEqual([
    ["林晚", "灯还亮着吗？"],
    ["沈砚", "早就灭了。"],
  ]);
});
