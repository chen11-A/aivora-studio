import {randomUUID} from "node:crypto";
import type {ProjectCommand,ProjectRepository} from "../core";
import {alignProposalToMeasuredAudio,compileAnimatic,proposeDirector} from "../director";
import {currentDirectorProposal} from "../film";
import {selectShotReferenceCandidates} from "../film/shot-references";
import {compileVoiceTracks,editPictureWithSubtitleVoices,isSubtitleVoiceTrack} from "../subtitles";
import {appendAudioClip,compileTimeline,frameToTick,moveAudioClip,removeAudioClip,reorderVideoClips,rollVideoCut,setAudioGain,setAudioPan,setDialogueDucking,setVideoAudio,setVideoRetime,setVideoTransition,splitVideoClip,trimClip,videoDurationTick,type TimelineDocument} from "../timeline";
import type {RevisionEdit,Snapshot} from "./contracts";
import {validateShotGroup} from "./shot-group";
import {updateWordHighlightApproval} from "./word-highlight";

export function adoptedTimeline(snapshot: Snapshot, shotId: string, assetId: string, take?:{id:string;sourceInTick:number;sourceOutTick:number}): TimelineDocument {
  if (!snapshot.shots.some((shot) => shot.id === shotId)) throw new Error("镜头不存在。");
  const asset = snapshot.assets.find((item) => item.id === assetId);
  const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
  if (!asset || asset.kind !== "video" || asset.durationTick === undefined || !track) {
    throw new Error("请先导入有效的视频素材。");
  }
  const frameTick = frameToTick(1, snapshot.timeline.frameRate);
  const sourceOutTick = Math.floor(asset.durationTick / frameTick) * frameTick;
  if (sourceOutTick < frameTick) throw new Error("视频不足一帧。");
  const adopted = { id: shotId, shotId, assetId, sourceInTick: take?.sourceInTick??0, sourceOutTick:take?.sourceOutTick??sourceOutTick, ...(take?{takeId:take.id}:{}), timelineStartTick: 0, ...(snapshot.timeline.audioMode === "mixed" ? { audio: { participation: "native-mix" as const, gain: 1 } } : {}) };
  if(track.clips.filter(clip=>(clip.shotId??clip.id)===shotId).length>1)throw new Error("当前镜头已拆分成多个剪辑片段，请保留现有剪辑；采用新版前先明确重组。");
  const existing = track.clips.findIndex((clip) => clip.id === shotId);
  let clips = track.clips.slice();
  if (existing >= 0) {
    clips[existing] = adopted;
  } else {
    const order = currentDirectorProposal(snapshot.film)?.shots ?? snapshot.shots;
    const shotIndex = order.findIndex((shot) => shot.id === shotId);
    const later = clips.findIndex((clip) => order.findIndex((shot) => shot.id === (clip.shotId??clip.id)) > shotIndex);
    clips.splice(later < 0 ? clips.length : later, 0, adopted);
  }
  let cursor = 0;
  clips = clips.map((clip) => {
    const positioned = { ...clip, timelineStartTick: cursor };
    cursor += videoDurationTick(clip,snapshot.timeline.frameRate);
    return positioned;
  });
  return { ...snapshot.timeline, tracks: snapshot.timeline.tracks.map((item) => item.id === track.id ? { ...item, clips } : item) };
}

export function asMixed(timeline: TimelineDocument): TimelineDocument {
  if (timeline.audioMode === "mixed") return timeline;
  if (timeline.tracks.some(track=>track.kind==="audio"&&track.clips.some(clip=>!clip.audioRole))) throw new Error("现有独立音轨未标记声音角色，无法自动转为混音模式。");
  return { ...timeline, audioMode: "mixed", tracks: timeline.tracks.map(track => ({
    ...track, clips: track.clips.map(clip => track.kind === "video"
      ? { ...clip, audio: { participation: timeline.audioMode === "tracks" ? "mute" : "native-mix", gain: 1 } }
      : { ...clip, gain: clip.gain??1 }),
  })) };
}

export function localTake(snapshot:Snapshot,shotId:string,assetId:string){
 const proposal=currentDirectorProposal(snapshot.film);const outline=snapshot.film.outline;
 const shot=proposal?.shots.find(s=>s.id===shotId);
 const asset=snapshot.assets.find(item=>item.id===assetId&&item.kind==="video");
 if(!proposal||!shot||!outline||!asset?.durationTick)throw new Error("请采用当前导演计划，并导入真实视频。");
 const frameTick=frameToTick(1,snapshot.timeline.frameRate);
 const refs = selectShotReferenceCandidates(snapshot.film, shot).map((c) => c.id);
 return {id:randomUUID(),shotId,assetId,scriptRevision:snapshot.film.scriptRevision,outlineId:outline.id,proposalId:proposal.id,referenceCandidateIds:refs,sourceInTick:0,sourceOutTick:Math.floor(asset.durationTick/frameTick)*frameTick};
}

export function compileRevisionCommand(
  repository: ProjectRepository<TimelineDocument>,
  snapshot: Snapshot,
  edit: Exclude<RevisionEdit, { type: "undo" | "redo" }>,
): ProjectCommand<TimelineDocument> {
  const editPicture = (fn: (timeline: TimelineDocument) => TimelineDocument) =>
    editPictureWithSubtitleVoices(
      snapshot.timeline,
      snapshot.production.subtitleDocuments.find((item) => item.episodeId === snapshot.production.activeEpisodeId)?.document,
      snapshot.assets,
      fn,
    );

  switch (edit.type) {
    case "editScript":
    case "renameProject":
    case "setCharacterVoice":
    case "reorderProjectShots":
    case "setEpisodeOverlay":
    case "setShotLock":
    case "setSceneStage":
    case "setStageBinding":
    case "setFilmOutline":
    case "adoptDirectorProposal":
    case "adoptAssetCandidate":
    case "addDirectorRevisionCard":
      return edit;
    case "setProjectIntent": {
      const longSide = Math.max(snapshot.timeline.width, snapshot.timeline.height);
      const shortSide = Math.min(snapshot.timeline.width, snapshot.timeline.height);
      const width = edit.intent.aspectRatio === "9:16" ? shortSide : longSide;
      const height = edit.intent.aspectRatio === "9:16" ? longSide : shortSide;
      const canResize = (snapshot.production.episodeOverlays.length === 0) &&
        (width === snapshot.timeline.width && height === snapshot.timeline.height ||
          snapshot.timeline.tracks.every((t) => t.clips.length === 0));
      return {
        type: "setProjectIntent",
        intent: edit.intent,
        ...(canResize && (width !== snapshot.timeline.width || height !== snapshot.timeline.height)
          ? { timeline: { ...snapshot.timeline, width, height } }
          : {}),
      };
    }
    case "setEpisodeSubtitles": {
      const previous = snapshot.production.subtitleDocuments.find((item) => item.episodeId === edit.episodeId)?.document;
      const approvals = previous?.wordHighlightApprovals;
      if (JSON.stringify(approvals ?? []) !== JSON.stringify(edit.document.wordHighlightApprovals ?? [])) {
        throw new Error("逐词高亮审批须在语音证据复核入口明确操作。");
      }
      return edit;
    }
    case "approveWordHighlight":
    case "clearWordHighlight": {
      const episodeId = snapshot.production.activeEpisodeId;
      if (!episodeId) throw new Error("没有当前分集。");
      const document = updateWordHighlightApproval(
        repository,
        snapshot,
        edit.type === "approveWordHighlight"
          ? { kind: "approve", recordId: edit.recordId, characterId: edit.characterId }
          : { kind: "clear", lineId: edit.lineId, language: edit.language },
      );
      return { type: "setEpisodeSubtitles", episodeId, document };
    }
    case "proposeDirector": {
      const outline = snapshot.film.outline;
      if (!outline || outline.scriptRevision !== snapshot.film.scriptRevision) throw new Error("请确认当前剧本的故事节拍。");
      return {
        type: "addDirectorProposal",
        proposal: proposeDirector(outline, {
          id: randomUUID(),
          frameRate: snapshot.timeline.frameRate,
          ...(snapshot.project.intent?.targetDurationSec ? { targetSeconds: snapshot.project.intent.targetDurationSec } : {}),
        }),
      };
    }
    case "adjustProposal": {
      const prior = snapshot.film.proposals.find((item) => item.id === edit.proposalId);
      const outline = snapshot.film.outline;
      if (!prior || !outline || prior.outlineId !== outline.id || prior.scriptRevision !== snapshot.film.scriptRevision || !prior.shots.some((shot) => shot.id === edit.shotId)) {
        throw new Error("导演计划已过期。");
      }
      const proposal = { ...prior, id: randomUUID(), shots: prior.shots.map((shot) => shot.id === edit.shotId ? { ...shot, durationTick: edit.durationTick } : shot) };
      compileAnimatic(outline, proposal, snapshot.timeline.frameRate);
      return { type: "addDirectorProposal", proposal };
    }
    case "setShotVariantOverride": {
      const prior = snapshot.film.proposals.find((item) => item.id === edit.proposalId);
      const outline = snapshot.film.outline;
      if (!prior || !outline || prior.outlineId !== outline.id || prior.scriptRevision !== snapshot.film.scriptRevision) {
        throw new Error("导演计划已过期。");
      }
      if (edit.variantId !== undefined && !snapshot.film.variants.some((v) => v.id === edit.variantId && v.entityId === edit.entityId)) {
        throw new Error("所选变体不属于该角色/场景/道具。");
      }
      const proposal = {
        ...prior,
        id: randomUUID(),
        shots: prior.shots.map((shot) => {
          if (shot.id !== edit.shotId) return shot;
          const nextOverrides = { ...(shot.variantOverrides ?? {}) };
          if (edit.variantId) nextOverrides[edit.entityId] = edit.variantId;
          else delete nextOverrides[edit.entityId];
          return {
            ...shot,
            ...(Object.keys(nextOverrides).length ? { variantOverrides: nextOverrides } : { variantOverrides: undefined }),
          };
        }),
      };
      return { type: "addDirectorProposal", proposal };
    }
    case "alignProposalToGuideAudio": {
      const prior = snapshot.film.proposals.find((item) => item.id === edit.proposalId);
      const outline = snapshot.film.outline;
      if (!prior || !outline || prior.outlineId !== outline.id || prior.scriptRevision !== snapshot.film.scriptRevision) {
        throw new Error("导演计划已过期。");
      }
      const proposal = alignProposalToMeasuredAudio(outline, prior, snapshot.timeline.frameRate, randomUUID(), edit.measurements);
      return { type: "addDirectorProposal", proposal };
    }
    case "addAssetCandidate": {
      const outline = snapshot.film.outline;
      if (!outline || outline.scriptRevision !== snapshot.film.scriptRevision) throw new Error("请确认当前剧本的故事节拍。");
      if (!snapshot.assets.some((asset) => asset.id === edit.assetId && asset.kind === "image")) throw new Error("请选择导入的参考图片。");
      return {
        type: "addAssetCandidate",
        candidate: {
          id: randomUUID(),
          entityId: edit.entityId,
          assetId: edit.assetId,
          scriptRevision: snapshot.film.scriptRevision,
          outlineId: outline.id,
          role: edit.role?.trim() || "primary",
          variantId: edit.variantId,
        },
      };
    }
    case "applySubtitleVoiceTracks": {
      const document = snapshot.production.subtitleDocuments.find((item) => item.episodeId === snapshot.production.activeEpisodeId)?.document;
      if (!document) throw new Error("当前分集没有字幕语种版本。");
      const voices = compileVoiceTracks(document, compileTimeline(snapshot.timeline), snapshot.assets);
      const mixed = asMixed(snapshot.timeline);
      return { type: "replaceTimeline", timeline: { ...mixed, tracks: [...mixed.tracks.filter((track) => !isSubtitleVoiceTrack(track.id)), ...voices] } };
    }
    case "addFilmVariant": {
      const outline = snapshot.film.outline;
      if (!outline || outline.scriptRevision !== snapshot.film.scriptRevision) throw new Error("请确认当前提纲。");
      return { type: "addFilmVariant", variant: { id: randomUUID(), entityId: edit.entityId, name: edit.name.trim(), description: edit.description, scriptRevision: snapshot.film.scriptRevision, outlineId: outline.id } };
    }
    case "addEpisode":
      return { type: "addEpisode", episode: { id: randomUUID(), title: edit.title.trim() } };
    case "selectEpisode":
      return { type: "selectEpisode", episodeId: edit.episodeId, initialTimeline: { ...snapshot.timeline, tracks: [{ id: "video-main", kind: "video", clips: [] }], audioMode: "native" } };
    case "registerShotGroup": {
      if (edit.manualReviewed !== true) throw new Error("请先人工确认原片切点。");
      const mapped = validateShotGroup(snapshot, edit.assetId, edit.rows);
      return {
        type: "registerShotGroup",
        groupId: randomUUID(),
        sourceSha256: mapped.asset.sha256,
        ...(edit.boundarySource ? { boundarySource: edit.boundarySource } : {}),
        takes: mapped.rows.map((row) => ({ ...localTake(snapshot, row.shotId, mapped.asset.id), sourceInTick: row.sourceInTick, sourceOutTick: row.sourceOutTick })),
      };
    }
    case "addShotTake":
      return { type: "addShotTake", take: localTake(snapshot, edit.shotId, edit.assetId) };
    case "adoptShotTake": {
      const take = snapshot.production.takes.find((item) => item.id === edit.takeId);
      if (!take) throw new Error("候选不存在。");
      return { type: "adoptShotTake", takeId: take.id, timeline: editPicture((timeline) => adoptedTimeline({ ...snapshot, timeline }, take.shotId, take.assetId, take)) };
    }
    case "addScene": {
      const episode = snapshot.episodes.find((item) => item.id === snapshot.production.activeEpisodeId) ?? snapshot.episodes[0];
      if (!episode) throw new Error("工程缺少分集。");
      return { type: "addScene", scene: { id: randomUUID(), episodeId: episode.id, title: edit.title.trim() } };
    }
    case "addShot":
      return { type: "addShot", shot: { id: randomUUID(), sceneId: edit.sceneId, title: edit.title.trim() } };
    case "assignVideo": {
      if (snapshot.production.takeSelections.find((item) => item.shotId === edit.shotId)?.locked) throw new Error("镜头已锁定，请先解锁。");
      const proposal = currentDirectorProposal(snapshot.film);
      if (proposal?.shots.some((shot) => shot.id === edit.shotId)) {
        const existing = snapshot.production.takes.find((item) => !item.group && item.shotId === edit.shotId && item.assetId === edit.assetId && item.proposalId === proposal.id && item.scriptRevision === snapshot.film.scriptRevision);
        const take = existing ?? localTake(snapshot, edit.shotId, edit.assetId);
        return { type: "adoptShotTake", takeId: take.id, ...(!existing ? { createTake: take } : {}), timeline: editPicture((timeline) => adoptedTimeline({ ...snapshot, timeline }, take.shotId, take.assetId, take)) };
      }
      return { type: "replaceTimeline", timeline: editPicture((timeline) => adoptedTimeline({ ...snapshot, timeline }, edit.shotId, edit.assetId)) };
    }
    case "split": {
      const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      return { type: "replaceTimeline", timeline: editPicture((timeline) => splitVideoClip(timeline, track.id, edit.clipId, edit.atFrame, randomUUID())) };
    }
    case "roll": {
      const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      return { type: "replaceTimeline", timeline: editPicture((timeline) => rollVideoCut(timeline, track.id, edit.leftClipId, edit.rightClipId, edit.deltaFrames)) };
    }
    case "setVideoTransition": {
      const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      return { type: "replaceTimeline", timeline: editPicture((timeline) => setVideoTransition(timeline, track.id, edit.rightClipId, edit.transition)) };
    }
    case "setRetime": {
      const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      return {
        type: "replaceTimeline",
        timeline: editPicture((timeline) => {
          if (edit.audioPolicy) timeline = setVideoAudio(asMixed(timeline), track.id, edit.clipId, { participation: edit.audioPolicy, gain: 0 });
          return setVideoRetime(timeline, track.id, edit.clipId, edit.retime);
        }),
      };
    }
    case "setDialogueDucking":
      return { type: "replaceTimeline", timeline: setDialogueDucking(snapshot.timeline, edit.enabled) };
    case "setVideoAudio": {
      const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      return { type: "replaceTimeline", timeline: setVideoAudio(asMixed(snapshot.timeline), track.id, edit.clipId, edit.audio) };
    }
    case "addAudio": {
      const asset = snapshot.assets.find((item) => item.id === edit.assetId && item.kind === "audio");
      if (!asset?.durationTick) throw new Error("请选择已导入音频。");
      const plan = compileTimeline(snapshot.timeline);
      const duration = Math.min(asset.durationTick, plan.totalTicks - edit.timelineStartTick);
      if (duration <= 0) throw new Error("音频片段须在当前成片时长内。");
      return {
        type: "replaceTimeline",
        timeline: appendAudioClip(asMixed(snapshot.timeline), randomUUID(), {
          id: randomUUID(),
          assetId: edit.assetId,
          sourceInTick: 0,
          sourceOutTick: duration,
          timelineStartTick: edit.timelineStartTick,
          audioRole: edit.audioRole,
          gain: edit.gain,
        }),
      };
    }
    case "setAudioPan":
      if (isSubtitleVoiceTrack(edit.trackId)) throw new Error("字幕派生配音暂保持居中；不可直接修改声道平衡。");
      return { type: "replaceTimeline", timeline: setAudioPan(snapshot.timeline, edit.trackId, edit.clipId, edit.pan) };
    case "setAudioGain":
      if (isSubtitleVoiceTrack(edit.trackId)) throw new Error("字幕派生配音音量由字幕轨统一管理，不可直接修改。");
      return { type: "replaceTimeline", timeline: setAudioGain(snapshot.timeline, edit.trackId, edit.clipId, edit.gain) };
    case "moveAudio":
      if (isSubtitleVoiceTrack(edit.trackId)) throw new Error("字幕配音轨随原镜头时间自动对齐，请修改字幕依据后重新应用，不直接移动。");
      return { type: "replaceTimeline", timeline: moveAudioClip(snapshot.timeline, edit.trackId, edit.clipId, edit.timelineStartTick) };
    case "trimAudio":
      if (isSubtitleVoiceTrack(edit.trackId)) throw new Error("字幕配音轨由字幕起止控制，不可直接裁切。");
      return { type: "replaceTimeline", timeline: trimClip(snapshot.timeline, edit.trackId, edit.clipId, edit.sourceInTick, edit.sourceOutTick) };
    case "removeAudio":
      if (isSubtitleVoiceTrack(edit.trackId)) throw new Error("字幕配音轨由字幕依据派生，请在字幕面板清除配音绑定。");
      return { type: "replaceTimeline", timeline: removeAudioClip(snapshot.timeline, edit.trackId, edit.clipId) };
    case "trim": {
      const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      return { type: "replaceTimeline", timeline: editPicture((timeline) => trimClip(timeline, track.id, edit.clipId, edit.sourceInTick, edit.sourceOutTick)) };
    }
    case "reorder": {
      const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
      if (!track) throw new Error("没有主画面轨。");
      return { type: "replaceTimeline", timeline: editPicture((timeline) => reorderVideoClips(timeline, track.id, edit.clipIds)) };
    }
  }
}
