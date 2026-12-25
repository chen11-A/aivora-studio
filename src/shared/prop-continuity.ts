import type { AllowedContinuityChange, ContinuityValidationError, PropOwnership } from "./types/continuity";
import type { DirectorProposal } from "./types/jobs";

export type PropContinuityChange = AllowedContinuityChange & {
  fromHand?: string;
  toHand?: string;
};

export type PropContinuityError = Omit<ContinuityValidationError, "code"> & {
  code: ContinuityValidationError["code"] | "UNJUSTIFIED_PROP_HAND_CHANGE";
};

type Observation = { prop: PropOwnership; shotTitle: string };
const known = (value?: string) => Boolean(value?.trim() && value !== "unknown" && value !== "未知");
const knownHand = (hand?: string) => Boolean(hand && hand !== "unknown" && hand !== "none");

function justified(
  from: PropOwnership,
  to: PropOwnership,
  changes: PropContinuityChange[],
): boolean {
  return changes.some(
    (change) =>
      change.kind === "prop_transfer" &&
      Boolean(change.storyJustification?.trim()) &&
      change.propName === to.propName &&
      change.fromHolder === from.holder &&
      change.toHolder === to.holder &&
      (!knownHand(from.hand) || !change.fromHand || change.fromHand === from.hand) &&
      (!knownHand(to.hand) || !change.toHand || change.toHand === to.hand) &&
      (from.holder !== to.holder || (change.fromHand === from.hand && change.toHand === to.hand)),
  );
}

export function reviewPropContinuity(proposal: DirectorProposal): {
  status: "conflict" | "unknown" | "observed";
  knowledgeStatus: "not_evaluated";
  errors: PropContinuityError[];
} {
  const errors: PropContinuityError[] = [];
  let uncertain = false;
  let observed = false;
  const previous = new Map<string, Observation>();
  let firstScene = true;
  for (const scene of proposal.scenes) {
    if (!firstScene) uncertain = true; // Story time and branch across scenes are not yet represented.
    firstScene = false;
    for (const shot of scene.shots) {
      const incoming = shot.continuityIn?.propHolders ?? [];
      const outgoing = shot.continuityOut?.propHolders ?? [];
      if (!incoming.length || !outgoing.length) uncertain = true;
      const check = (before: Observation, after: PropOwnership, inShot: boolean) => {
        if (!known(before.prop.holder) || !known(after.holder)) {
          uncertain = true;
          return;
        }
        if (!knownHand(before.prop.hand) || !knownHand(after.hand)) uncertain = true;
        const holderChanged = before.prop.holder !== after.holder;
        const handChanged =
          !holderChanged &&
          knownHand(before.prop.hand) &&
          knownHand(after.hand) &&
          before.prop.hand !== after.hand;
        if (
          (!holderChanged && !handChanged) ||
          justified(before.prop, after, (shot.allowedChanges ?? []) as PropContinuityChange[])
        ) {
          return;
        }
        errors.push({
          code: handChanged
            ? "UNJUSTIFIED_PROP_HAND_CHANGE"
            : inShot
              ? "UNDECLARED_PROP_TRANSFER"
              : "UNJUSTIFIED_PROP_HOLDER_JUMP",
          sceneTitle: scene.title,
          shotTitle: shot.title,
          message: `道具「${after.propName}」从镜头「${before.shotTitle}」的 ${before.prop.holder}/${before.prop.hand ?? "未知手"} 变为镜头「${shot.title}」的 ${after.holder}/${after.hand ?? "未知手"}，缺少匹配双方及手别的明确交接依据。`,
        });
      };
      for (const prop of incoming) {
        if (!known(prop.holder) || !knownHand(prop.hand)) uncertain = true;
        else observed = true;
        const before = previous.get(prop.propName);
        if (before) check(before, prop, false);
      }
      for (const prop of outgoing) {
        if (!known(prop.holder) || !knownHand(prop.hand)) uncertain = true;
        else observed = true;
        const before = incoming.find((entry) => entry.propName === prop.propName);
        if (before) check({ prop: before, shotTitle: shot.title }, prop, true);
        previous.set(prop.propName, { prop, shotTitle: shot.title });
      }
      for (const prop of incoming) {
        if (!outgoing.some((entry) => entry.propName === prop.propName)) {
          uncertain = true;
          previous.set(prop.propName, { prop, shotTitle: shot.title });
        }
      }
    }
  }
  return {
    status: errors.length ? "conflict" : uncertain || !observed ? "unknown" : "observed",
    knowledgeStatus: "not_evaluated",
    errors,
  };
}
