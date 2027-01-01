import type { FilmBeat, Grip } from "../film/types";
import { propCues } from "./shot-cues";
import type { WriterDraft, WriterShot } from "./writers-room";

const hand = { 左手:"left", 右手:"right", 双手:"both" } as const;
function representable(who: string, side: string) {
  return who === "桌面" || (!!who && Object.hasOwn(hand,side));
}
function handoff(propId: string, before: Grip | null, after: Grip | null): NonNullable<FilmBeat["handoff"]> {
  const event = !before ? after ? "take" : "hold" : !after ? "leave" :
    before.holderId !== after.holderId ? "transfer" : before.hand !== after.hand ? "change-hand" : "hold";
  return { propId, before, after, event };
}

/** FilmBeat supports one handoff and permanently carries it into later shots.
 * Bind only complete, unambiguous primary chains. If an endpoint is unknown,
 * an arm is used or an object becomes secondary, keep its per-shot information
 * in the cues and visible directions. Never leave a stale hand in StoryState. */
export function structuredProps(draft: WriterDraft) {
  const skipGrip = new Set<string>(), skipState = new Set<string>();
  const seen = new Map<string, ReturnType<typeof propCues>[number]>();
  for (const shot of draft.shots) {
    for (const [i,c] of propCues(shot).entries()) {
      const prior=seen.get(c.key);
      if (!shot.propCues || i || !representable(c.holderIn,c.handIn) || !representable(c.holderOut,c.handOut) ||
          (prior && (prior.holderOut !== c.holderIn || prior.handOut !== c.handIn))) skipGrip.add(c.key);
      if (!c.stateIn || !c.stateOut || (prior && prior.stateOut !== c.stateIn)) skipState.add(c.key);
      seen.set(c.key,c);
    }
  }
  return (s: WriterShot, props:string[], cast:string[]) => {
    const result: Pick<FilmBeat,"handoff"|"stateBefore"|"stateAfter"> = {};
    const grip = (who:string, side:string):Grip|null => who === "桌面" ? null :
      {holderId:cast[s.cast.indexOf(who)]!,hand:hand[side as keyof typeof hand]};
    for (const [i,c] of (s.propCues??[]).entries()) {
      const id = props[i]!;
      if (!skipState.has(c.key)) {
        (result.stateBefore ??= {})[id] = c.stateIn;
        (result.stateAfter ??= {})[id] = c.stateOut;
      }
      if (!skipGrip.has(c.key) && (c.holderIn !== "桌面" || c.holderOut !== "桌面"))
        result.handoff = handoff(id,grip(c.holderIn,c.handIn),grip(c.holderOut,c.handOut));
    }
    return result;
  };
}
