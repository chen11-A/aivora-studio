import { propIdentity, propKey, sameHolder, transferMatches } from "./prop-identity";
import type { AllowedContinuityChange, ContinuityValidationError, PropOwnership } from "./types/continuity";
import { resolveShotContinuityPlan } from "./shot-seam-helpers";
import { matchProposedScenesToExisting, matchProposedShotsToExisting } from "./shot-matcher";
import { stripStoryBeatMarker } from "./story-obligations";
import { isScreenplayTargetHeader } from "./screenplay-writing";
import type { ProjectWorkspace, Shot, ShotContinuityPlan } from "./types/domain";
import type { DirectorProposal } from "./types/jobs";

export type PropContinuityChange = AllowedContinuityChange & {
  fromHand?: string;
  toHand?: string;
};

export type PropContinuityError = Omit<ContinuityValidationError, "code"> & {
  code: ContinuityValidationError["code"] | "UNJUSTIFIED_PROP_HAND_CHANGE";
};

type Observation = { prop: PropOwnership; shotTitle: string; scene: string; episode: string };
type Evidence = {
  episode: string; scene: string; shot: string; timeline: string; propName: string;
  edge: "入" | "出" | "前集"; state: string; basis?: string;
};
const handNames = { left: "左手", right: "右手", both: "双手", none: "未手持", unknown: "手别未知" };
function state(prop: PropOwnership) {
  return prop.holder + (prop.holderAssetId ? " (" + prop.holderAssetId + ")" : "") + " · " + handNames[prop.hand ?? "unknown"];
}
const current = "现时";

// Only explicit author time markers in the saved script can make a separate timeline.
// Model-supplied titles, quoted memories and invented release notes never turn off the check.
function scriptTimes(script: string) {
  let timeline = current;
  return script.split(/\r?\n+/).map((s) => stripStoryBeatMarker(s.trim()))
    .filter((s) => s && !isScreenplayTargetHeader(s))
    .map((line, index) => {
      const heading = /^第\s*[零一二三四五六七八九十百千万0-9]+\s*[场幕](?:[\s·:：—-]|$)/.test(line);
      if (heading) timeline = current;
      const marker = heading ? line.replace(/^第\s*[零一二三四五六七八九十百千万0-9]+\s*[场幕][\s·:：—-]*/, "") : line;
      if (/^(?:【|\[|（)?(?:回到现实|回到现在|回到当下|回忆结束|闪回结束|现时)(?:】|\]|）|[\s·:：，,。—-]|$)/.test(marker)) timeline = current;
      else if (/^(?:【|\[|（)?(?:回忆|闪回)(?:】|\]|）|[\s·:：，,。—-]|$)/.test(marker)
        || (heading && /[\s·:：—-](?:回忆|闪回)(?:[\s·:：—-]|$)/.test(marker))) {
        timeline = "回忆 · 原文第 " + (index + 1) + " 段";
      }
      return timeline;
    });
}

function priorEpisodes(ws: ProjectWorkspace, episodeId: string, names: Set<string>, ambiguity: () => void) {
  const ids = propIdentity(ws.assets);
  const target = ws.episodes.find((e) => e.id === episodeId);
  const previous = new Map<string, Observation>();
  if (!target || !names.size) return previous;
  for (const ep of ws.episodes.filter((e) => e.orderIndex < target.orderIndex).sort((a,b) => a.orderIndex - b.orderIndex)) {
    const times = scriptTimes(ep.scriptText);
    const scenes = new Map(ws.scenes.filter((s) => s.episodeId === ep.id).map((s) => [s.id, s]));
    for (const shot of ws.shots.filter((s) => s.episodeId === ep.id).sort((a,b) => a.orderIndex - b.orderIndex)) {
      const source = scenes.get(shot.sceneId);
      const paragraph = shot.sourceSpan?.paragraphStart ?? source?.paragraphStart;
      if (!source || paragraph === undefined || times[paragraph] !== current) continue;
      const saved = resolveShotContinuityPlan(shot);
      // An entrance with no exit is not a confirmed carry into another episode.
      for (const [edge, list] of [["in", saved?.continuityIn], ["out", saved?.continuityOut]] as const) {
        for (const raw of list?.propHolders ?? []) {
          if (!names.has(raw.propName)) continue;
          const prop = ids.ownership(raw);
          if (!prop) {
            ambiguity();
            for (const [key, prev] of previous) if (prev.prop.propName === raw.propName) previous.delete(key);
          } else if (edge === "in" || !known(prop.holder)) previous.delete(propKey(prop));
          else previous.set(propKey(prop), { prop, episode: ep.title, scene: source.title, shotTitle: shot.title });
        }
      }
    }
  }
  return previous;
}

function preservedShots(proposal: DirectorProposal, ws?: ProjectWorkspace | null, episodeId?: string) {
  if (!ws || !episodeId) return new Map<number, Shot>();
  const matchedSceneByIndex = matchProposedScenesToExisting(proposal.scenes, ws.scenes.filter((s) => s.episodeId === episodeId));
  let flatIndex = 0;
  return matchProposedShotsToExisting(
    proposal.scenes.flatMap((sc, sceneIndex) => sc.shots.map((shot) => ({ shot, sceneIndex, flatIndex: flatIndex++ }))),
    ws.shots.filter((s) => s.episodeId === episodeId), { matchedSceneByIndex },
  );
}

const known = (value?: string) => Boolean(value?.trim() && !/^(unknown|未知|不明)$/i.test(value.trim()));
const knownHand = (hand?: string) => Boolean(hand && hand !== "unknown" && hand !== "none");


// A pair can explain one shot's entrance → exit only. Never search, reorder or splice paths.
function transferEvidence(
  ids: ReturnType<typeof propIdentity>, changes: AllowedContinuityChange[],
  from: PropOwnership, to: PropOwnership, local?: ShotContinuityPlan | null,
): AllowedContinuityChange[] {
  const refers = (p: { propName?: string; propAssetId?: string }) =>
    p.propName === to.propName || (!!to.propAssetId && p.propAssetId === to.propAssetId);
  const steps = changes.flatMap((c, index) =>
    c.kind === "prop_transfer" && refers(c) ? [{ index, change: ids.transfer(c) }] : []);
  // Keep the legacy single transfer rule, including its uncertainty about omitted hands.
  if (steps.length === 1) {
    const direct = steps[0]!.change;
    return direct && transferMatches(direct, from, to) ? [direct] : [];
  }
  if (!local || local.allowedChanges !== changes || steps.length !== 2 ||
      steps[1]!.index !== steps[0]!.index + 1) return [];

  function explicitOwner(list: PropOwnership[] | undefined, expected: PropOwnership) {
    const owners = list?.filter(refers);
    const p = owners?.length === 1 ? ids.ownership(owners[0]!) : null;
    return p && p.propName === to.propName && propKey(p) === propKey(to) &&
      p.holder === expected.holder && sameHolder(p, expected) &&
      p.hand !== undefined && p.hand !== "unknown" && p.hand === expected.hand;
  }
  if (!explicitOwner(local.continuityIn?.propHolders, from) ||
      !explicitOwner(local.continuityOut?.propHolders, to)) return [];
  const first = steps[0]!.change, second = steps[1]!.change;
  if (!first || !second || !first.toHolder || !known(first.toHolder) || !knownHand(first.toHand) ||
      !known(first.storyJustification) || !known(second.storyJustification) ||
      !known(first.summary) || !known(second.summary) ||
      first.fromHand !== from.hand || second.fromHand !== first.toHand || second.toHand !== to.hand) return [];
  const middle: PropOwnership = {
    propName: to.propName, propAssetId: to.propAssetId, holder: first.toHolder,
    holderAssetId: first.toHolderAssetId, hand: first.toHand,
  };
  if ((sameHolder(from, middle) && from.hand === middle.hand) ||
      (sameHolder(middle, to) && middle.hand === to.hand) ||
      !transferMatches(first, from, middle) || !transferMatches(second, middle, to)) return [];
  return [first, second];
}

export function reviewPropContinuity(
  proposal: DirectorProposal,
  workspace?: ProjectWorkspace | null,
  episodeId = proposal.targetEpisodeId,
): {
  status: "conflict" | "unknown" | "observed";
  knowledgeStatus: "not_evaluated";
  errors: PropContinuityError[];
  evidence: Evidence[];
} {
  const errors: PropContinuityError[] = [];
  const evidence: Evidence[] = [];
  const episode = workspace?.episodes.find((e) => e.id === episodeId);
  const times = scriptTimes(episode?.scriptText ?? "");
  const names = new Set(proposal.scenes.flatMap((s) => s.shots.flatMap((shot) =>
    [...(shot.continuityIn?.propHolders ?? []), ...(shot.continuityOut?.propHolders ?? [])].map((p) => p.propName),
  )));
  if (!names.size) return { status: "unknown", knowledgeStatus: "not_evaluated", errors, evidence };
  const matches = preservedShots(proposal, workspace, episodeId);
  let uncertain = false;
  const ids = propIdentity(workspace?.assets);
  const present = workspace && episodeId ? priorEpisodes(workspace, episodeId, names, () => { uncertain = true; }) : new Map<string, Observation>();
  for (const { prop, shotTitle, scene, episode: source } of present.values()) {
    evidence.push({ episode: source, scene, shot: shotTitle, timeline: current, propName: prop.propName, edge: "前集", state: state(prop) });
  }
  const lines = new Map<string, Map<string, Observation>>([[current, present]]);

  let observed = false;
  let flatIndex = 0;
  for (const scene of proposal.scenes) {
    if (!episode && proposal.scenes.length > 1) uncertain = true;
    for (const shot of scene.shots) {
      const matched = matches.get(flatIndex++);
      const saved = resolveShotContinuityPlan(matched);
      const span = matched?.locked ? matched.sourceSpan : shot.sourceSpan;
      const paragraph = span?.paragraphStart ?? scene.paragraphStart;
      const timeline = paragraph === undefined ? current : times[paragraph] ?? current;
      if (episode && (paragraph === undefined || !times[paragraph])) uncertain = true;
      const previous = lines.get(timeline) ?? new Map<string, Observation>();
      lines.set(timeline, previous);
      const incoming = ((matched?.locked ? saved?.continuityIn : shot.continuityIn ?? saved?.continuityIn)?.propHolders ?? []);
      const outgoing = ((matched?.locked ? saved?.continuityOut : shot.continuityOut ?? saved?.continuityOut)?.propHolders ?? []);
      const changes = (matched?.locked ? saved?.allowedChanges : shot.allowedChanges ?? saved?.allowedChanges) ?? [];
      if (!incoming.length || !outgoing.length) uncertain = true;
      const title = matched?.locked ? matched.title : shot.title;
      const label = episode?.title ?? proposal.targetEpisodeTitle ?? "";
      for (const [edge, props] of [["入", incoming], ["出", outgoing]] as const) {
        const seen = new Map<string, PropOwnership>();
        for (const raw of props) {
          const prop = ids.ownership(raw);
          if (!prop) {
            uncertain = true;
            evidence.push({ episode: label, scene: scene.title, shot: title, timeline, edge,
              propName: raw.propName, state: state(raw), basis: "同名或无效素材 ID，待核对双方身份" });
            for (const [key, prev] of previous) if (prev.prop.propName === raw.propName) previous.delete(key);
            continue;
          }
          const key = propKey(prop);
          const matches = (p: PropOwnership) => {
            const bound = ids.ownership(p);
            return !!bound && propKey(bound) === key;
          };
          const entry: Evidence = { episode: label, scene: scene.title, shot: title, timeline, edge,
            propName: prop.propName + (prop.propAssetId ? " (" + prop.propAssetId + ")" : ""), state: state(prop) };
          evidence.push(entry);
          const duplicate = seen.get(key);
          if (duplicate && state(duplicate) !== state(prop)) {
            errors.push({ code: "UNDECLARED_PROP_TRANSFER", sceneTitle: scene.title, shotTitle: title,
              message: "「" + title + "」" + edge + "镜同时记有两种「" + prop.propName + "」归属，请核对。" });
          }
          seen.set(key, prop);
          const before = previous.get(key);
          const inside = edge === "出" && incoming.some(matches);
          if (!known(prop.holder) || !knownHand(prop.hand)) uncertain = true;
          else observed = true;
          if (edge === "出" && !inside) uncertain = true;
          if (edge === "入" && !outgoing.some(matches)) uncertain = true;
          if (before && known(before.prop.holder) && known(prop.holder)) {
            const holderChange = !sameHolder(before.prop, prop);
            const handChange = !holderChange && knownHand(before.prop.hand) && knownHand(prop.hand) && before.prop.hand !== prop.hand;
            if (holderChange || handChange) {
              const local = inside ? (matched?.locked ? saved : shot) : undefined;
              const proof = transferEvidence(ids, changes, before.prop, prop, local);
              if (proof.length) {
                entry.basis = proof.map(c => c.storyJustification).join(" → ");
                if (proof.some(c => !c.fromHand || !c.toHand)) uncertain = true;
              } else {
                const from = [before.episode, before.scene, before.shotTitle].filter(Boolean).join(" / ");
                errors.push({
                  code: handChange ? "UNJUSTIFIED_PROP_HAND_CHANGE" : inside ? "UNDECLARED_PROP_TRANSFER" : "UNJUSTIFIED_PROP_HOLDER_JUMP",
                  sceneTitle: scene.title, shotTitle: title,
                  message: "道具「" + prop.propName + "」从「" + from + "」的 " + state(before.prop) +
                    " 变为「" + scene.title + " / " + title + "」的 " + state(prop) + "，缺少匹配双方及手别的明确交接依据。",
                });
              }
            }
          }
          if (known(prop.holder) && (knownHand(prop.hand) || !before || !sameHolder(before.prop, prop))) {
            previous.set(key, { prop, shotTitle: title, scene: scene.title, episode: label });
          }
        }
      }
    }
  }
  return {
    status: errors.length ? "conflict" : uncertain || !observed ? "unknown" : "observed",
    knowledgeStatus: "not_evaluated",
    errors, evidence,
  };
}
