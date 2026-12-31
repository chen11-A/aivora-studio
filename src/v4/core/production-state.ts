import { currentAssetCandidates, currentDirectorProposal } from "../film";
import { assertWindowSourceAllowed,validateRegisteredWindows,compileTimeline,type TimelineDocument } from "../timeline";
import { stageGuideBasis } from "../stage-export";
import { assertPlannedStageRangeCurrent } from "../stage/planning";
import { prepareGuidedAdoption,prepareFixedWindowAdoption } from "../production/guided-adoption";
import { prepareJoinWindow } from "../production/join-window";
import { assertActionTiming } from "../production/window-timing";
import { verifySingleWindowOverlay } from "../production/window-overlay";
import { compileOverlay, overlayTimelineBasis } from "../overlay/domain";
import { byId } from "../film/validation";
import { validateSubtitleDocument } from "../subtitles";
import { canonicalJson, detached } from "./json";
import { setEpisodeOverlay, validateOverlayState } from "./overlay-state";
import type { ProjectContent, TimelineValidator } from "./types";
import type { ProductionCommand, ProductionJob, ProductionState, ShotBasis, ShotTake } from "../production";

export function initialProduction<T>(episodeId?: string): ProductionState<T> {
  return { ...(episodeId === undefined ? {} : { activeEpisodeId: episodeId }),
    episodeTimelines: [], takes: [], takeSelections: [], jobs: [], subtitleDocuments: [], episodeOverlays: [] };
}

/** Only user-editable fields are restored; provider/job records and async inbox results survive undo. */
export type ProductionBundle<T> = Omit<ProductionState<T>, "jobs" | "takes"> & { timeline: T };
export function productionBundle<T>(content: ProjectContent<T>): ProductionBundle<T> {
  const { activeEpisodeId, episodeTimelines, takeSelections, subtitleDocuments, episodeOverlays = [] } = content.production;
  return detached({ activeEpisodeId, episodeTimelines, takeSelections, subtitleDocuments, episodeOverlays, timeline: content.timeline });
}
export function restoreProduction<T>(content: ProjectContent<T>, bundle: ProductionBundle<T>): void {
  const { timeline, ...state } = detached(bundle);
  delete content.production.activeEpisodeId;
  Object.assign(content.production, state, { episodeOverlays: state.episodeOverlays ?? [] });
  content.timeline = timeline;
}

function label(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name}无效。`);
}
function range(start: number, end: number, max: number | undefined): void {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || max === undefined || end > max) {
    throw new Error("素材源区间无效。");
  }
}
function shotEpisode<T>(content: ProjectContent<T>, shotId: string): string | undefined {
  const shot = content.shots.find((entry) => entry.id === shotId);
  return content.scenes.find((scene) => scene.id === shot?.sceneId)?.episodeId;
}
function assertEpisode<T>(content: ProjectContent<T>, episodeId: string): void {
  if (!content.episodes.some((episode) => episode.id === episodeId)) throw new Error("分集不存在。");
}

function validateBasisShape(basis: ShotBasis): void {
  for (const id of [basis.shotId, basis.scriptRevision, basis.outlineId, basis.proposalId]) label(id, "生成基准 ID");
  if (!Array.isArray(basis.referenceCandidateIds) || new Set(basis.referenceCandidateIds).size !== basis.referenceCandidateIds.length) {
    throw new Error("生成参考列表重复或无效。");
  }
  for (const id of basis.referenceCandidateIds) label(id, "参考候选 ID");
}

/** For current generation/adoption, confirm the exact shot and all declared reference selections. */
function requireCurrentBasis<T>(content: ProjectContent<T>, basis: ShotBasis): void {
  validateBasisShape(basis);
  const proposal = currentDirectorProposal(content.film);
  if (!proposal || proposal.id !== basis.proposalId || proposal.scriptRevision !== basis.scriptRevision ||
      proposal.outlineId !== basis.outlineId || !proposal.shots.some((shot) => shot.id === basis.shotId)) {
    throw new Error("镜头生成基准修订已变化。");
  }
  const shot = proposal.shots.find((entry) => entry.id === basis.shotId)!;
  const selected = currentAssetCandidates(content.film);
  if (basis.referenceCandidateIds.some((id) => !selected.some((candidate) =>
    candidate.id === id && shot.referenceEntityIds.includes(candidate.entityId)))) throw new Error("镜头生成参考已变化。");
}

function sameBasis(a: ShotBasis, b: ShotBasis): boolean {
  return a.shotId === b.shotId && a.scriptRevision === b.scriptRevision &&
    a.outlineId === b.outlineId && a.proposalId === b.proposalId &&
    canonicalJson(a.referenceCandidateIds) === canonicalJson(b.referenceCandidateIds);
}

function validateTake<T>(content: ProjectContent<T>, take: ShotTake): void {
  label(take.id, "镜头候选 ID");
  if(take.staleReason!==undefined)label(take.staleReason,"过期候选原因");
  if(take.stageGuide!==undefined&&!/^[a-f0-9]{64}$/.test(take.stageGuide.basisSha256))throw Error("舞台指导依据摘要无效。");
  validateBasisShape(take);
  const asset = content.assets.find((entry) => entry.id === take.assetId);
  if (!asset || asset.kind !== "video") throw new Error("镜头候选必须指向已登记视频。");
  range(take.sourceInTick, take.sourceOutTick, asset.durationTick);
}
function appendTake<T>(content: ProjectContent<T>, take: ShotTake, grouped = false): boolean {
  if (!grouped && take.group !== undefined) throw new Error("镜头组必须整组登记。");
  validateTake(content, take);
  const old = content.production.takes.find((entry) => entry.id === take.id);
  if (old) {
    if (canonicalJson(old) !== canonicalJson(take)) throw new Error("不可变镜头候选 ID 已绑定其他内容。");
    return false;
  }
  content.production.takes.push(detached(take));
  return true;
}

/** Group members retain their exact original source ranges; no edit to adopted picture. */
function validateGroup<T>(content: ProjectContent<T>, members: ShotTake[]): void {
  if (members.length < 2) throw new Error("镜头组至少包含两个镜头。");
  const first = members[0]!;
  const group = first.group;
  if (!group || !["manual", "auto-detected-reviewed"].includes(group.boundarySource)) throw new Error("镜头组切点依据无效。");
  label(group.id, "镜头组 ID");
  const asset = content.assets.find((entry) => entry.id === first.assetId);
  if (!asset || asset.sha256 !== group.sourceSha256) throw new Error("镜头组原始视频摘要错配。");
  byId(members, "组内镜头候选");
  const shots = new Set<string>();
  let end = -1;
  for (const take of members) {
    validateTake(content, take);
    if (canonicalJson(take.group) !== canonicalJson(group) || take.assetId !== first.assetId ||
        take.scriptRevision !== first.scriptRevision || take.outlineId !== first.outlineId || take.proposalId !== first.proposalId ||
        shots.has(take.shotId) || take.sourceInTick < end) throw new Error("镜头组成员身份、依据或源区间顺序错配。");
    end = take.sourceOutTick;
    shots.add(take.shotId);
  }
}
type GroupCommand = Extract<ProductionCommand<unknown>, { type: "registerShotGroup" }>;
export function registerShotGroup<T>(content: ProjectContent<T>, command: GroupCommand): boolean {
  if (command.takes.some((take) => take.group !== undefined)) throw new Error("镜头组关联由整组登记建立。");
  const boundarySource = command.boundarySource ?? "manual";
  const members = command.takes.map((take) => ({ ...take, group: {
    id: command.groupId, sourceSha256: command.sourceSha256, boundarySource,
  } }));
  validateGroup(content, members);
  const proposal = currentDirectorProposal(content.film);
  let previous = -1;
  const episode = shotEpisode(content, members[0]!.shotId);
  for (const member of members) {
    requireCurrentBasis(content, member);
    const index = proposal!.shots.findIndex((shot) => shot.id === member.shotId);
    if (!episode || shotEpisode(content, member.shotId) !== episode || index <= previous) {
      throw new Error("镜头组必须按同一分集的当前镜头顺序登记。");
    }
    previous = index;
  }
  const old = content.production.takes.filter((take) => take.group?.id === command.groupId);
  if (old.length) {
    if (canonicalJson(old) !== canonicalJson(members)) throw new Error("镜头组 ID 已绑定其他成员。");
    return false;
  }
  if (members.some((member) => content.production.takes.some((take) => take.id === member.id))) {
    throw new Error("镜头组候选 ID 已存在。");
  }
  for (const member of members) appendTake(content, member, true);
  return true;
}
export function removeShotGroup<T>(content: ProjectContent<T>, groupId: string): GroupCommand {
  const members = content.production.takes.filter((take) => take.group?.id === groupId);
  if (!members.length) throw new Error("镜头组不存在。");
  const { sourceSha256, boundarySource } = members[0]!.group!;
  content.production.takes = content.production.takes.filter((take) => take.group?.id !== groupId);
  return { type: "registerShotGroup", groupId, sourceSha256,
    ...(boundarySource !== "manual" ? { boundarySource } : {}),
    takes: members.map(({ group: _group, ...take }) => take) };
}

interface Placement {
  id: string; shotId?: string; takeId?: string; assetId: string; sourceInTick: number; sourceOutTick: number;
}
function videoPlacements<T>(timeline: T): Placement[] {
  const candidate = timeline as unknown as { tracks?: { kind: string; clips: Placement[] }[] };
  return Array.isArray(candidate?.tracks) ? candidate.tracks.filter((track) => track.kind === "video").flatMap((track) => track.clips) : [];
}
function validateEpisodeTimeline<T>(content: ProjectContent<T>, episodeId: string | undefined, timeline: T): void {
  const doc=timeline as unknown as TimelineDocument;
  if(doc?.version===1 && Array.isArray(doc.tracks))validateRegisteredWindows(doc,content.production.takes,content.assets);
  if (!episodeId) return;
  for (const clip of videoPlacements(timeline)) {
    // Manual media placements may have no director shot. Explicit shot association must not cross episodes.
    const linkedEpisode = shotEpisode(content, clip.shotId ?? clip.id);
    if (linkedEpisode && linkedEpisode !== episodeId) {
      throw new Error("视频片段关联了其他分集或不存在的镜头。");
    }
  }
}

export function validateProductionState<T>(content: ProjectContent<T>, validateTimeline?: TimelineValidator<T>): void {
  const p = content.production;
  if (!p) throw new Error("制作数据不存在。");
  if (p.activeEpisodeId !== undefined) assertEpisode(content, p.activeEpisodeId);
  validateEpisodeTimeline(content, p.activeEpisodeId, content.timeline);
  const episodeIds = new Set([p.activeEpisodeId]);
  for (const record of p.episodeTimelines) {
    assertEpisode(content, record.episodeId);
    if (episodeIds.has(record.episodeId)) throw new Error("分集时间线重复。");
    episodeIds.add(record.episodeId);
    validateTimeline?.(record.timeline, content.assets);
    validateEpisodeTimeline(content, record.episodeId, record.timeline);
  }
  validateOverlayState(content);
  const takes = byId(p.takes, "镜头候选");
  const jobs = byId(p.jobs, "镜头任务");
  const groups = new Map<string, ShotTake[]>();
  for (const take of takes.values()) if (take.group) {
    const members = groups.get(take.group.id) ?? [];
    members.push(take);
    groups.set(take.group.id, members);
  }
  for (const members of groups.values()) validateGroup(content, members);
  for (const take of takes.values()) {
    validateBasisShape(take);
    // Late results remain recoverable even if their prior local asset-registration was undone.
    if (content.assets.some((asset) => asset.id === take.assetId)) validateTake(content, take);
  }
  for (const job of jobs.values()) {
    validateBasisShape(job);
    if (!["queued", "running", "succeeded", "failed", "cancelled", "unknown"].includes(job.status) ||
        (job.status === "succeeded" && (!job.takeId || !takes.has(job.takeId)))) throw new Error("镜头任务状态不一致。");
    if (job.providerReceiptId !== undefined) label(job.providerReceiptId, "供应商账本链接");
  }
  const selections = new Set<string>();
  for (const selection of p.takeSelections) {
    if (selections.has(selection.shotId) || typeof selection.locked !== "boolean" ||
        (selection.takeId !== undefined && takes.get(selection.takeId)?.shotId !== selection.shotId)) {
      throw new Error("镜头采用或锁定记录不一致。");
    }
    selections.add(selection.shotId);
  }
  const subtitles = new Set<string>();
  for (const record of p.subtitleDocuments) {
    assertEpisode(content, record.episodeId);
    if (subtitles.has(record.episodeId)) throw new Error("分集字幕记录重复。");
    subtitles.add(record.episodeId);
    validateSubtitleDocument(record.document);
    for (const line of record.document.lines) {
      if (shotEpisode(content, line.shotId) !== record.episodeId) throw new Error("字幕与分集镜头不一致。");
      const outlines = [...content.film.previousOutlines, ...(content.film.outline ? [content.film.outline] : [])];
      const knownBeats = outlines.flatMap((outline) => outline.beats).filter((beat) => beat.id === line.beatId);
      if (knownBeats.length && !knownBeats.some((beat) => beat.kind === "dialogue" && beat.text === line.sourceText)) {
        throw new Error("字幕原文与剧本台词不一致。");
      }
      if (line.takeId !== undefined) {
        const take = takes.get(line.takeId);
        if (!take || take.shotId !== line.shotId || take.assetId !== line.videoAssetId ||
            line.sourceInTick < take.sourceInTick || line.sourceOutTick > take.sourceOutTick) throw new Error("字幕与镜头候选的源定位错配。");
      }
      const video = content.assets.find((asset) => asset.id === line.videoAssetId && asset.kind === "video");
      if (!video) throw new Error("字幕源视频素材不存在。");
      range(line.sourceInTick, line.sourceOutTick, video.durationTick);
      for (const variant of line.variants) if (variant.voice) {
        const audio = content.assets.find((asset) => asset.id === variant.voice?.assetId && asset.kind === "audio");
        if (!audio) throw new Error("字幕配音素材不存在。");
        range(variant.voice.sourceInTick, variant.voice.sourceOutTick, audio.durationTick);
      }
    }
  }
}

function setReceipt(job: ProductionJob, id: string | undefined): void {
  if (id === undefined) return;
  label(id, "供应商账本链接");
  if (job.providerReceiptId && job.providerReceiptId !== id) throw new Error("任务已经关联其他供应商账本请求。");
  job.providerReceiptId = id;
}
export function isJobCommand<T>(command: ProductionCommand<T> | { type: string }): boolean {
  return ["queueShotJobs", "markShotJobRunning", "finishShotJob"].includes(command.type);
}

/** Durable local workflow state, not financial status. These mutations are outside user undo/redo. */
export function applyJobCommand<T>(content: ProjectContent<T>, command: ProductionCommand<T>): boolean {
  const p = content.production;
  const before = canonicalJson([p.jobs, p.takes, content.assets]);
  if (command.type === "queueShotJobs") {
    if (!Array.isArray(command.jobs) || command.jobs.length === 0) throw new Error("批量任务为空。");
    if (command.controlAssets) {
      for (const controlAsset of command.controlAssets) {
        const existing = content.assets.find((entry) => entry.id === controlAsset.id);
        if (existing) {
          if (existing.sha256 !== controlAsset.sha256 || existing.byteLength !== controlAsset.byteLength ||
              existing.kind !== controlAsset.kind || existing.durationTick !== controlAsset.durationTick) {
            throw new Error("控制素材 ID 已绑定其他内容。");
          }
        } else {
          content.assets.push(detached(controlAsset));
        }
      }
    }
    byId(command.jobs, "批量镜头任务");
    for (const request of command.jobs) {
      const existing = p.jobs.find((job) => job.id === request.id);
      if (existing) {
        if (!sameBasis(existing, request)) throw new Error("任务 ID 已绑定其他生成基准。");
        continue;
      }
      requireCurrentBasis(content, request);
      if (p.takeSelections.some((selection) => selection.shotId === request.shotId && selection.locked)) throw new Error("锁定镜头不能批量生成。");
      p.jobs.push({ id: request.id, shotId: request.shotId, scriptRevision: request.scriptRevision,
        outlineId: request.outlineId, proposalId: request.proposalId,
        referenceCandidateIds: [...request.referenceCandidateIds], status: "queued" });
    }
  } else if (command.type === "markShotJobRunning" || command.type === "finishShotJob") {
    const job = p.jobs.find((entry) => entry.id === command.jobId);
    if (!job) throw new Error("镜头任务不存在。");
    setReceipt(job, command.providerReceiptId);
    if (command.type === "markShotJobRunning") {
      if (!["queued", "running"].includes(job.status)) throw new Error("任务不能重复进入运行状态。");
      job.status = "running";
    } else {
      if (!["succeeded", "failed", "cancelled", "unknown"].includes(command.outcome)) throw new Error("任务结果状态无效。");
      if (!["queued", "running", "unknown"].includes(job.status) && job.status !== command.outcome) throw new Error("已结束任务不能被其他结果覆盖。");
      if (command.outcome === "succeeded") {
        if (job.status === "queued" || !command.take || !sameBasis(job, command.take) ||
            (job.takeId !== undefined && job.takeId !== command.take.id)) throw new Error("任务回片与请求基准错配。");
        if (command.asset) {
          if (command.asset.id !== command.take.assetId) throw new Error("任务回片素材 ID 错配。");
          const existing = content.assets.find((entry) => entry.id === command.asset!.id);
          if (existing) {
            if (existing.sha256 !== command.asset.sha256 || existing.byteLength !== command.asset.byteLength ||
                existing.kind !== command.asset.kind || existing.durationTick !== command.asset.durationTick) throw new Error("回片素材 ID 已绑定其他内容。");
            if (command.asset.provenance !== undefined &&
                canonicalJson(existing.provenance ?? null) !== canonicalJson(command.asset.provenance)) {
              throw new Error("回片素材 ID 已登记不同的原始来源。");
            }
          } else content.assets.push(detached(command.asset));
        }
        if (job.takeId !== command.take.id && p.takes.some((take) => take.id === command.take!.id)) {
          throw new Error("任务回片候选 ID 已被其他结果使用。");
        }
        appendTake(content, command.take);
        job.takeId = command.take.id;
      } else if (command.take || command.asset) throw new Error("未成功的任务不能记录成功回片。");
      if (command.error !== undefined) label(command.error, "任务说明");
      if (job.status === "succeeded" || job.status === "failed" || job.status === "cancelled") {
        if (job.error !== command.error) throw new Error("已结束任务记录不可改写。");
      }
      job.status = command.outcome;
      if (command.error === undefined) delete job.error;
      else job.error = command.error;
    }
  } else throw new Error("不是镜头任务命令。");
  return canonicalJson([p.jobs, p.takes, content.assets]) !== before;
}

export function applyProductionCommand<T>(content: ProjectContent<T>, command: ProductionCommand<T>): boolean {
  const p = content.production;
  const before = canonicalJson([productionBundle(content), p.takes]);
  switch (command.type) {
    case "selectEpisode": {
      assertEpisode(content, command.episodeId);
      if (p.activeEpisodeId === command.episodeId) return false;
      const index = p.episodeTimelines.findIndex((record) => record.episodeId === command.episodeId);
      const timeline = index >= 0 ? p.episodeTimelines.splice(index, 1)[0]!.timeline : command.initialTimeline;
      if (timeline === undefined) throw new Error("新分集必须提供初始时间线。");
      if (p.activeEpisodeId !== undefined) p.episodeTimelines.push({ episodeId: p.activeEpisodeId, timeline: content.timeline });
      p.activeEpisodeId = command.episodeId;
      content.timeline = detached(timeline);
      break;
    }
    case "setEpisodeOverlay":
      return setEpisodeOverlay(content, command.episodeId, command.document, command.timelineBasis);
    case "setEpisodeSubtitles": {
      assertEpisode(content, command.episodeId);
      validateSubtitleDocument(command.document);
      const index = p.subtitleDocuments.findIndex((record) => record.episodeId === command.episodeId);
      const old = p.subtitleDocuments[index]?.document;
      for (const line of command.document.lines) {
        const previous = old?.lines.find((entry) => entry.id === line.id);
        if (previous && (previous.beatId !== line.beatId || previous.sourceText !== line.sourceText ||
            previous.shotId !== line.shotId || previous.videoAssetId !== line.videoAssetId ||
            previous.originClipId !== line.originClipId || previous.takeId !== line.takeId ||
            previous.sourceInTick !== line.sourceInTick || previous.sourceOutTick !== line.sourceOutTick)) {
          throw new Error("字幕原文与源定位不可被翻译覆盖。");
        }
        for (const variant of line.variants) {
          const prior = previous?.variants.find((entry) => entry.language === variant.language);
          if (prior && canonicalJson(prior) !== canonicalJson(variant) &&
              (variant.revision !== prior.revision + 1 || (prior.manual && !variant.manual))) {
            throw new Error("字幕语言修订已变化或受人工编辑保护。");
          }
          if (prior?.voice && prior.text !== variant.text && variant.voice &&
              canonicalJson(prior.voice) === canonicalJson(variant.voice)) {
            throw new Error("台词已改变，请保存新文字后重新绑定已核对的录音；不沿用旧版配音。");
          }
        }
      }
      const record = { episodeId: command.episodeId, document: detached(command.document) };
      if (index < 0) p.subtitleDocuments.push(record); else p.subtitleDocuments[index] = record;
      break;
    }
    case "addShotTake":
      requireCurrentBasis(content, command.take);
      return appendTake(content, command.take);
    case "adoptShotTake": {
      if (command.createTake) {
        if (command.createTake.id !== command.takeId) throw new Error("新建候选与采用候选 ID 不一致。");
        requireCurrentBasis(content, command.createTake);
        appendTake(content, command.createTake);
      }
      const take = p.takes.find((entry) => entry.id === command.takeId);
      if (!take) throw new Error("镜头候选不存在。");
      requireCurrentBasis(content, take); validateTake(content, take);
      if(take.staleReason)throw Error("该回片已过期，不能直接采用。");
      if(take.stageGuide){
        const input=content as unknown as ProjectContent<TimelineDocument>,render=compileTimeline(input.timeline);
        assertPlannedStageRangeCurrent(input,render,take.stageGuide.range);
        if(stageGuideBasis(content.stage,render,take.stageGuide.range,take.stageGuide.options)!==take.stageGuide.basisSha256)
          throw Error("舞台指导依据已变化，不能直接采用旧回片。");
      }
      const selection = p.takeSelections.find((entry) => entry.shotId === take.shotId);
      if (selection?.locked && selection.takeId !== take.id) throw new Error("镜头已锁定。");
      if(command.windowEdit!==undefined && command.fixedWindow!==true)throw Error("局部换画必须锁定原窗口。");
      if(command.fixedWindow!==undefined&&command.fixedWindow!==true)throw Error("固定窗口采用必须明确确认。");
      if(command.fixedWindow&&take.stageGuide)throw Error("控制回片保留其已验证的专用采用合同。");
      if(take.stageGuide||command.fixedWindow){
        if(shotEpisode(content,take.shotId)!==p.activeEpisodeId)throw Error("候选不属于当前分集。");
        const record=p.subtitleDocuments.find(item=>item.episodeId===p.activeEpisodeId);
        const shot=currentDirectorProposal(content.film)!.shots.find(item=>item.id===take.shotId)!;
        const timeline=content.timeline as unknown as TimelineDocument;
        let prepared:ReturnType<typeof prepareGuidedAdoption>;
        if(command.fixedWindow){
          const prior=p.takes.find(item=>item.id===selection?.takeId);
          if(!prior||prior.id===take.id||prior.shotId!==take.shotId||prior.staleReason||prior.scriptRevision!==take.scriptRevision||
            prior.outlineId!==take.outlineId||prior.proposalId!==take.proposalId)throw Error("固定窗口需要同一当前镜头已采用的真实候选。");
          const join=command.windowEdit?.join;
          const overlay=p.episodeOverlays?.find(item=>item.episodeId===p.activeEpisodeId&&item.document.clips.length);
          if(join!==undefined){
            if(command.createTake||command.timeline!==undefined)throw Error("整镜合并只能使用已登记候选，不能另附剪辑。");
            const decision=prepareJoinWindow(content as unknown as ProjectContent<TimelineDocument>,take.shotId,take.id,command.windowEdit!.sourceStart,command.windowEdit);
            if(canonicalJson(decision)!==canonicalJson(command.windowEdit))throw Error("合并依据或 V2 复核已变化，请重新确认。");
          }else if(overlay&&!command.windowEdit)throw Error("当前分集有绑定主画面的叠加轨，请先明确处理叠加依据，不自动改写。");
          if(command.windowEdit){
            const edit=command.windowEdit;
            assertWindowSourceAllowed(content.film.revisionCards,take,content.assets,p.takes);
            if(!join){
              verifySingleWindowOverlay(content as unknown as ProjectContent<TimelineDocument>,edit);
              const segments=compileTimeline(timeline).videoSpans.filter(s=>(s.shotId??s.clipId)===take.shotId);
              const span=segments.find(s=>s.clipId===edit.clipId);
              if(!span)throw Error("原镜放置已变化。");
              assertActionTiming(content as unknown as ProjectContent<TimelineDocument>,take.shotId,edit,
                span.outputStartFrame-segments[0]!.outputStartFrame+edit.targetStart,edit.targetEnd-edit.targetStart);
            }
          }
          prepared=prepareFixedWindowAdoption(timeline,record?.document,prior,take,shot.lines,content.assets,command.subtitleReanchorReviewed===true,command.windowEdit);
          if(overlay&&(join?.rebindStill||command.windowEdit?.preserveStill)){
            const next=compileTimeline(detached(prepared.timeline));
            const before=compileOverlay(overlay.document,compileTimeline(timeline));
            const after=compileOverlay(overlay.document,next);
            if(before.width!==after.width||before.height!==after.height||before.totalFrames!==after.totalFrames||
              canonicalJson(before.frameRate)!==canonicalJson(after.frameRate)||canonicalJson(before.clips)!==canonicalJson(after.clips))
              throw Error("V2 画幅、位置或时钟变化，已停止换画。");
            overlay.timelineBasis=overlayTimelineBasis(next);
          }
        }else prepared=prepareGuidedAdoption(timeline,record?.document,take,shot.lines,content.assets,command.subtitleReanchorReviewed===true);
        if(command.timeline!==undefined&&canonicalJson(command.timeline)!==canonicalJson(prepared.timeline))throw Error("固定窗口或控制回片不能附带其它剪辑修改。");
        content.timeline=detached(prepared.timeline) as unknown as T;
        if(record&&prepared.document)record.document=detached(prepared.document);
      }else if (command.timeline !== undefined) {
        const placements = videoPlacements(command.timeline).filter((clip) => (clip.shotId ?? clip.id) === take.shotId);
        if (shotEpisode(content, take.shotId) !== p.activeEpisodeId || !placements.some((clip) =>
          clip.assetId === take.assetId && (clip.takeId === undefined || clip.takeId === take.id) && clip.sourceInTick >= take.sourceInTick && clip.sourceOutTick <= take.sourceOutTick)) {
          throw new Error("采用候选与当前分集时间线素材或源区间错配。");
        }
        content.timeline = detached(command.timeline);
      }
      if (selection) selection.takeId = take.id;
      else p.takeSelections.push({ shotId: take.shotId, takeId: take.id, locked: false });
      break;
    }
    case "setShotLock": {
      if (!shotEpisode(content, command.shotId) || typeof command.locked !== "boolean") throw new Error("镜头锁定命令无效。");
      const selection = p.takeSelections.find((entry) => entry.shotId === command.shotId);
      if (selection) selection.locked = command.locked;
      else p.takeSelections.push({ shotId: command.shotId, locked: command.locked });
      break;
    }
    default: throw new Error("不是可撤销制作命令。");
  }
  return canonicalJson([productionBundle(content), p.takes]) !== before;
}

export function removeManualTake<T>(content: ProjectContent<T>, id: string): ShotTake {
  if (content.production.jobs.some((job) => job.takeId === id)) throw new Error("供应商任务回片不能通过编辑撤销删除。");
  const index = content.production.takes.findIndex((entry) => entry.id === id);
  if (index < 0) throw new Error("镜头候选不存在。");
  return content.production.takes.splice(index, 1)[0]!;
}
