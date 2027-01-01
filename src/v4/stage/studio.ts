import { canonicalJson, detached } from "../core/json";
import type { ProjectContent } from "../core/types";
import { currentDirectorProposal, type DirectorShot } from "../film";
import { artForShot, artKey, isLocked, previewArt, validateArt, type ArtChange, type ArtState, type Input } from "./art";
import { contactReport, firstContactProblem, validateObservation, type Observation } from "./contact";
import { cutState, projectedEnd, type CutState } from "./cut-state";
import { validateRehearsal, type Rehearsal } from "./rehearsal";

export interface RehearsalEntry {
  key: string;
  durationTick: number;
  plan: Rehearsal;
  basis: string;
  previousBasis?: string;
}
export interface ReviewEntry { key: string; basis: string; observations: Observation[] }
export interface StudioState extends ArtState {
  plans: RehearsalEntry[];
  reviews: ReviewEntry[];
}
export type StudioChange = ArtChange |
  { kind: "plan"; shotId: string; plan: Rehearsal | null; basis: string } |
  { kind: "observe"; shotId: string; observation: Observation; basis: string };
export type StudioCommand = { type: "editStudio"; change: StudioChange };

export function validateStudio(studio?: StudioState) {
  if (studio === undefined) return;
  validateArt(studio);
  if (!Array.isArray(studio.plans) || !Array.isArray(studio.reviews)) throw Error("本地调度记录有误");
  const seen = new Set<string>();
  for (const p of studio.plans) {
    if (!p.key || typeof p.basis !== "string" || !p.basis || seen.has(p.key) || !Number.isSafeInteger(p.durationTick))
      throw Error("镜头排练记录重复或缺失");
    seen.add(p.key);
    validateRehearsal(p.plan, p.durationTick);
  }
  seen.clear();
  for (const review of studio.reviews) {
    if (!review.key || !review.basis || !Array.isArray(review.observations) || seen.has(review.key)) throw Error("实帧观察记录有误");
    const frames = new Set<number>();
    for (const o of review.observations) {
      validateObservation(o);
      if (frames.has(o.frame)) throw Error("同一主帧只能有一条当前标注");
      frames.add(o.frame);
    }
    seen.add(review.key);
  }
}

function compatible<T extends {basis:string}>(entry:T|undefined,input:Input,shot:DirectorShot) {
  if (!entry || entry.basis.includes('"visibleCutVersion":2')) return entry;
  const cut = cutState(input,shot);
  return cut.acceptsBasis(entry.basis) ? {...entry,basis:cut.basis} : entry;
}
export function findPlan(input: Input, shot: DirectorShot) {
  return compatible(input.stage?.studio?.plans.find(p => p.key === artKey(input, "shot", shot.id)),input,shot);
}
export function findReview(input: Input, shot: DirectorShot) {
  return compatible(input.stage?.studio?.reviews.find(r => r.key === artKey(input, "shot", shot.id)),input,shot);
}
// An exterior/interior pair can be one doorway, but only by explicit link.
export function doorwaySource(input: Input, shot: DirectorShot) {
  const shots = currentDirectorProposal(input.film)?.shots ?? [];
  const prior = shots[shots.findIndex(s => s.id === shot.id) - 1];
  if (!prior || prior.sceneId === shot.sceneId) return;
  const local = (id: string) => input.scenes.some(s => s.id === id && s.episodeId === input.production.activeEpisodeId);
  if (local(prior.sceneId) && local(shot.sceneId) && findPlan(input, prior)?.plan.action === "door") return prior;
}

export function previousShot(input: Input, shot: DirectorShot, plan: Rehearsal) {
  const shots = currentDirectorProposal(input.film)?.shots ?? [];
  const index = shots.findIndex(s => s.id === shot.id);
  if (index <= 0 || plan.relation === "cross" || plan.relation === "jump") return;
  if (plan.relation === "threshold") {
    const prior = doorwaySource(input, shot);
    if (prior && prior.id === plan.fromShot && plan.action === "door") return prior;
    return;
  }
  const previous = plan.relation === "resume" ? shots.slice(0, index).find(s => s.id === plan.fromShot) : shots[index-1];
  return previous?.sceneId === shot.sceneId ? previous : undefined;
}
export function previousEvidence(input: Input, shot: DirectorShot, plan: Rehearsal) {
  const prior = previousShot(input, shot, plan);
  if (!prior) return;
  const cut = cutState(input, prior);
  const review = findReview(input, prior);
  const entry = findPlan(input, prior);
  const observations = review?.basis === cut.basis ? review.observations : [];
  return { prior, cut, entry, observations, basis: canonicalJson({ id: prior.id, cut: cut.basis, plan: entry?.plan, observations }) };
}
// A legacy rehearsal stored the entire preceding cut inside the previous-shot record.
// Validate both layers. A changed observation or different plan must still invalidate it.
export function matchesPrior(stored: string | undefined, prev: ReturnType<typeof previousEvidence>) {
  if (stored === prev?.basis) return true;
  if (!stored || !prev) return false;
  try {
    const old = JSON.parse(stored);
    return typeof old?.cut === "string" && prev.cut.acceptsBasis(old.cut) &&
      stored === canonicalJson({id:prev.prior.id,cut:old.cut,plan:prev.entry?.plan,observations:prev.observations});
  } catch { return false; }
}
export function applyStudioChange<T>(content: ProjectContent<T>, change: StudioChange): void {
  const input = content as unknown as Input;
  const studio: StudioState = detached(content.stage.studio ?? { layers: [], frozen: [], plans: [], reviews: [] });
  if (change.kind === "art" || change.kind === "freeze") {
    Object.assign(studio, previewArt(input, change).art);
  } else if (change.kind === "plan" || change.kind === "observe") {
    const shot = currentDirectorProposal(content.film)?.shots.find(s => s.id === change.shotId);
    if (!shot || !content.scenes.some(s => s.id === shot.sceneId && s.episodeId === content.production.activeEpisodeId))
      throw Error("镜头不属于当前分集或导演计划");
    const key = artKey(input, "shot", shot.id);
    const cut = cutState(input, shot);
    if (change.basis !== cut.basis) throw Error("画幅、素材、机位或裁窗已变化，请重新查看");
    if (change.kind === "plan") {
      if (isLocked(input, shot.id)) throw Error("请先解除镜头锁");
      studio.plans = studio.plans.filter(item => item.key !== key);
      if (change.plan) {
        const p = change.plan;
        validateRehearsal(p, shot.durationTick);
        const previous = previousEvidence(input, shot, p);
        if (p.relation === "threshold" && (!previous || previous.entry?.plan.anchor !== p.anchor))
          throw Error("跨场反打须绑定同集相邻门镜及同一门框");
        if (!previous && ["match", "reverse", "resume"].includes(p.relation)) throw Error("请指定当前场次内较早的返回镜或改用换场");
        if (p.permitStack && !cut.end?.source.sha256) throw Error("无可核对的原片，不批准运动叠加");
        studio.plans.push({ key, plan: detached(p), durationTick: shot.durationTick, basis: cut.basis, previousBasis: previous?.basis });
      }
    } else {
      const o = change.observation;
      validateObservation(o);
      for (const id of [o.entrantId,o.supporterId]) {
        if (id && !input.film.outline?.entities.some(e=>e.kind==="character" && e.id===id))
          throw Error("扶页或入画角色不在当前剧本中，请核对角色身份");
      }
      const sample = cut.at(o.frame);
      if (!sample || sample.combined || sample.source.stale || !sample.source.sha256 || !sample.source.takeId)
        throw Error("请选择有明确源文件和候选的单一可见帧");
      const old = studio.reviews.find(r => r.key === key);
      const observations = old && cut.acceptsBasis(old.basis) ? old.observations.filter(x => x.frame !== o.frame) : [];
      observations.push(detached(o));
      studio.reviews = studio.reviews.filter(r => r.key !== key);
      studio.reviews.push({ key, basis: cut.basis, observations: observations.sort((a,b) => a.frame - b.frame) });
    }
  } else throw Error("未知的美术或排练编辑");
  validateStudio(studio);
  content.stage.studio = studio;
}

export function endContact(cut: CutState, observations: Observation[]) {
  const end = cut.end;
  if (!end || end.combined || end.source.stale || end.source.retime?.kind === "hold") return "末态缺失、混合、已失效或定格，无法核实平抽";
  const same = observations.filter(o => cut.at(o.frame)?.source.clipId === end.source.clipId);
  return contactReport(same, end.frame).reason;
}

export function joinIssues(input: Input, shot: DirectorShot, p: Rehearsal, cut: CutState) {
  const issues: string[] = [];
  const prev = previousEvidence(input, shot, p);
  if (!prev && p.relation === "threshold") issues.push("跨场同门依据缺失，请重新指定本集相邻的门镜。");
  if (!prev && ["match", "reverse", "resume"].includes(p.relation)) issues.push("上镜或插镜返回点不明，请核对同场关系。");
  if (p.executor !== "keep" && cut.end && (p.sourceMotion === "unknown" || p.sourceMotion === "moving" && !p.permitStack))
    issues.push("原片运镜未知或已有运动。请保留原片运动，或确认记录后再单独批准叠加。");
  if (p.action === "door" && (p.angleOut < p.angleIn || p.crossingOut < p.crossingIn) && !p.exception.trim())
    issues.push("本镜门角或过槛进度倒退，确有回拉请注明依据。");
  if (p.action !== "still" && !p.anchor.trim()) issues.push("请填写同一实物和部位的识别依据。");
  if (!prev) {
    if (p.contactMode === "first-touch") issues.push("首次触纸前须有同场相邻的留缝镜头。");
    if (p.action === "release" && p.relation !== "jump") issues.push("松手前缺少可核对的抽出镜头。");
    return issues;
  }
  const { entry, cut: upstream, observations } = prev;
  const prior = entry?.plan;
  const last = observations.find(o => o.frame === upstream.lastFrame);
  if (prior?.gripEnd && p.gripEnd && prior.gripEnd !== p.gripEnd &&
      ((prior.action === "touch" && p.action === "pull") || (prior.action === "pull" && p.action === "release")))
    issues.push("本镜和上镜指定的纸角夹点分属书页上下端，请复核同一纸角和指腹位置。");
  if (p.relation === "match" && prior && (prior.camera !== p.camera || prior.fov !== p.fov))
    issues.push("机位或视角已改，不可继续同机位接图。");
  if (p.relation === "threshold") {
    if (!entry || entry.basis !== upstream.basis || !upstream.end || upstream.end.combined ||
        upstream.end.source.stale || !upstream.end.source.sha256 || upstream.end.source.retime?.kind === "hold")
      issues.push("前场门镜缺少当前有效的单一出点，请重看原片。");
    if (cut.firstFrame !== undefined && (upstream.lastFrame === undefined || upstream.lastFrame + 1 !== cut.firstFrame ||
        cut.at(cut.firstFrame)?.combined)) issues.push("实际剪辑中两侧门镜未直接相接，请检查剪辑顺序或转场。");
    if (prior && (prior.hand !== p.hand || prior.angleOut !== p.angleIn || prior.crossingOut !== p.crossingIn))
      issues.push("两侧计划的门角、过槛或用手不一致，请核对前镜计划。");
    if (last?.phase === "door" && (last.angle !== p.angleIn || last.crossing !== p.crossingIn))
      issues.push("反打入态与前镜实测出点不一致，不能直接承接。");
  }
  if ((p.relation === "reverse" || p.relation === "threshold") && prior && prior.camera === p.camera)
    issues.push("反打仍沿用上镜机位，请先切换观察方向。");
  if (["door", "pull", "release"].includes(p.action) && prior && prior.action !== "still" && prior.anchor !== p.anchor)
    issues.push("实物、门轴或压页身份已变化，需重新建立接续。");
  if (p.action === "door" && (prior?.action === "door" || p.relation === "reverse" || p.relation === "match")) {
    if (prior?.action === "door" && prior.hinge !== p.hinge || last && last.hinge !== "unknown" && last.hinge !== p.hinge)
      issues.push("同一扇门的世界铰链位置不一致。");
    if (!last || last.phase !== "door" || last.visibility !== "clear" || last.hinge === "unknown" ||
        last.angle === null || last.crossing === null || last.anchor !== p.anchor)
      issues.push("上镜裁后门轴、门角或过槛阶段不可核实，不能继承预设。");
    else if ((p.angleIn < last.angle || p.crossingIn < last.crossing) && !p.exception.trim())
      issues.push("反打门角或过槛进度倒退，请恢复上镜出态或明确回拉依据。");
    if (p.ring === "hit" && (prior?.ring === "hit" || observations.some(o => o.bell === "hit"))) issues.push("同一次开门已起铃，后镜请只留余音。");
  }
  if (p.contactMode === "leave-gap" && prior?.action === "turn" &&
      (entry?.basis !== upstream.basis || !upstream.end || upstream.end.combined || upstream.end.source.stale ||
       upstream.end.source.retime?.kind === "hold" || prior.anchor !== p.anchor || prior.edge !== p.edge ||
       last?.phase !== "corner" || last.visibility !== "clear" || last.anchor !== p.anchor))
    issues.push("翻页镜实际末帧须核实同一摊开书页下仅露纸角，整封信外露不能作为入态。");
  if (p.action === "pull" && (prior?.contactMode === "leave-gap" || p.contactMode === "first-touch")) {
    const end = upstream.end;
    if (prior?.action !== "touch" || prior.contactMode !== "leave-gap" || p.contactMode !== "first-touch")
      issues.push("请在相邻镜头明确选择末帧留缝和本镜首次触纸，不推断已触纸。");
    else if (entry?.basis !== upstream.basis || !end || end.combined || end.source.stale || !end.source.sha256 ||
      end.source.retime?.kind === "hold" || previousShot(input,shot,{...p,relation:"auto"})?.id !== prev.prior.id ||
      (cut.firstFrame !== undefined && (end.frame+1 !== cut.firstFrame || cut.at(cut.firstFrame)?.combined)))
      issues.push("前镜留缝依据失效，须核实同场相邻镜的单一裁后出点。");
    else if (!matchesPrior(entry.previousBasis, previousEvidence(input, prev.prior, prior)) ||
      joinIssues(input,prev.prior,prior,upstream).length)
      issues.push("留缝镜的上游依据已变化或未通过，请先复核翻页出点。");
    else if (prior.hand !== p.hand || prior.edge !== p.edge || prior.anchor !== p.anchor ||
      last?.phase !== "approach" || last.visibility !== "clear" || last.anchor !== p.anchor ||
      observations.some(o => ["touch","grip","pull","held","lifted","slipped","released"].includes(o.phase)))
      issues.push("前镜实帧未证实同一纸角全程未触、末帧留缝。合书、已贴纸或遮挡均不能作为起点。");
  } else if (p.action === "pull" && prior?.action === "touch" &&
    (prior.hand !== p.hand || prior.edge !== p.edge || !last || last.phase !== "touch" || last.anchor !== p.anchor || last.visibility !== "clear"))
    issues.push("前镜切点尚未证实触纸，不能把碰书页或留缝当作已经贴纸。");
  if (p.action === "release") {
    if (prior?.action !== "pull" || prior.edge !== p.edge || prior.hand !== p.hand || last?.anchor !== p.anchor)
      issues.push("请核实上镜平抽、同一册同一页与同一夹点。");
    if (entry && prior?.action === "pull") {
      if (prior.contactMode === "first-touch") {
        const earlier = previousEvidence(input, prev.prior, prior);
        if (!matchesPrior(entry.previousBasis, earlier) || joinIssues(input,prev.prior,prior,upstream).length)
          issues.push("留缝到首次触纸的上游出点或记录需重新核对。");
        if (upstream.firstFrame === undefined || upstream.at(upstream.firstFrame)?.combined ||
            upstream.spans.length !== 1 || upstream.firstFrame+upstream.spans[0]!.outputFrames-1 !== upstream.lastFrame)
          issues.push("首次触纸至平抽的实际取段须为连续单一来源。");
        else {
          const evidence = firstContactProblem(observations, upstream.firstFrame, prior.anchor);
          if (evidence) issues.push(evidence);
        }
      }
      const projection = projectedEnd(upstream, prior, entry.durationTick);
      if (entry.basis !== upstream.basis) issues.push("前镜选版、动作或裁点已变化，请重审前镜。");
      if (!projection || projection.marginSec < 0) issues.push("前镜最后有效源时刻早于停稳或无法映射，不可直接接松手。");
    }
    const reason = endContact(upstream, observations);
    if (reason) issues.push(reason);
  }
  return issues;
}

/** The caller signs basis locally, not as prompt text. A new cut invalidates added motion.
 * Absence of a local rehearsal does not force ordinary shots into the precision workflow. */
function rehearsalMode(relation?: Rehearsal["relation"]): DirectorShot["continuityMode"] {
  if (!relation || relation === "auto") return undefined;
  if (relation === "match") return "same-camera";
  return relation === "cross" || relation === "jump" ? "cross-scene" : "camera-switch";
}

/** A planned relation is not proof that an upstream frame was delivered. */
export function plannedContinuity(input: Input, shot: DirectorShot, previous?: DirectorShot) {
  return rehearsalMode(findPlan(input,shot)?.plan.relation) ?? shot.continuityMode ?? (
    !previous || previous.sceneId !== shot.sceneId ? "cross-scene" :
      shot.category === "reaction" || previous.category !== shot.category ? "camera-switch" : "same-camera"
  );
}

export function shotStudio(input: Input, shot: DirectorShot) {
  const art = artForShot(input, shot);
  const entry = findPlan(input, shot);
  const issues = [...art.issues];
  let continuityMode: DirectorShot["continuityMode"];
  let motion: string | undefined;
  let basis = art.basis;
  if (entry) {
    const p = entry.plan, cut = cutState(input, shot);
    const prev = previousEvidence(input, shot, p);
    if (entry.basis !== cut.basis || !matchesPrior(entry.previousBasis, prev))
      issues.push("空间排练依据已变化，请复核本镜和上镜的实际裁点、机位与选版。");
    issues.push(...joinIssues(input, shot, p, cut));
    continuityMode = rehearsalMode(p.relation);
    motion = p.executor === "model" ? shot.cameraIntent ?? "" : "";
    basis = canonicalJson({ art: art.value, plan: p, cut: cut.basis, prior: prev?.basis });
  }
  return { issues, visualStyle: art.visualStyle, references: art.references, basis, motion, continuityMode };
}


