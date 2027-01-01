import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectAsset, ProjectSnapshot } from "../core";
import { currentDirectorProposal, type DirectorShot } from "../film";
import { findPlan, plannedContinuity, shotStudio } from "../stage/studio";
import { rehearsalDirection } from "../stage/direction";
import { shotSecrets } from "./shot-secrets";
import { stagedDraft } from "../story/staging-notes";
import { writerArt } from "../story/writers-room";
import { replaceLegacyTiming } from "../story/shot-cues";
import { propContinuity } from "../stage/prop-continuity";
import { roomDirection } from "../stage/room-direction";
import { eventPrompt } from "../film/events";
import { activeRevisionCards } from "../film/feedback";
import { continuityBasis, displayEndpoint } from "../app/continuity-basis";
import { probeMedia, type MediaTools, type ResolveMedia } from "../media";
import { LOCAL_INPUT_OPTIONS, publishNew, runMedia } from "../media/process";
import { readOmniReference, type ModelCapability, type OmniMode, type OmniReference } from "../providers";
import { frameToTick, sourceFrameAtTick, ticksToSeconds, type FrameRate, type TimelineDocument } from "../timeline";
import type { ShotTake } from "./types";

export type FailureCategory = "technical" | "semantic" | "consistency" | "seam" | "audio";

export interface FailureClassification {
  readonly category: FailureCategory;
  readonly label: string;
  readonly remediation: string;
}

export type PartialReshootMode = "seam-bridge" | "tail-extend" | "local-comfy-control" | "shot-endpoints";

export interface ContinuationPlan {
  readonly shotId: string;
  readonly continuityMode: "same-camera" | "camera-switch" | "cross-scene";
  readonly mode: OmniMode;
  readonly prompt: string;
  readonly durationSeconds: number;
  readonly aspectRatio: "16:9" | "9:16";
  readonly referenceCandidateIds: string[];
  readonly references: OmniReference[];
  readonly dependsOnShotId?: string;
  readonly studioBasis?: string;
  readonly selectedReferenceIds?: string[];
  readonly revisionCardIds: string[];
}

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * Classifies shot generation or inspection issues into R3's 5 actionable categories:
 * technical / semantic / consistency / seam / audio.
 */
export function classifyGenerationFailure(reason: string): FailureClassification {
  const text = reason.toLowerCase();
  if (/接缝|跳切|首尾帧|衔接|过渡|切点|seam|transition|jump\s*cut/i.test(text)) {
    return {
      category: "seam",
      label: "接缝不连贯",
      remediation: "建议使用「首尾帧接缝桥接（seam-bridge）」提取前镜末帧与后镜首帧生成过渡，或在剪辑台添加软叠化。",
    };
  }
  if (/服装|换装|变脸|色板|角色不一致|穿帮|外貌|道具丢失|consistency|identity|drift/i.test(text)) {
    return {
      category: "consistency",
      label: "角色/场景一致性偏移",
      remediation: "请检查镜头变体覆盖与正脸/全身参考图，锁定多角度参考后单镜重拍。",
    };
  }
  if (/口型|破音|静音|底噪|说话人|语速|配音|音画|audio|voice|loudness|asr/i.test(text)) {
    return {
      category: "audio",
      label: "对白或音画同步异常",
      remediation: "请重新生成角色绑定 TTS 或延长镜头时长匹配实测对白，避免压缩人声。",
    };
  }
  if (/漏拍|因果|剧情|动作缺失|走位|方向反|朝向|semantic|action|story/i.test(text)) {
    return {
      category: "semantic",
      label: "剧情动作或走位偏差",
      remediation: "建议写入导演修订卡明确必演动作，或导出 3D 舞台指导片驱动受控重拍。",
    };
  }
  return {
    category: "technical",
    label: "技术或协议错误",
    remediation: "请检查供应商配额冷却、网络连接或回片编码完整性，核实账本状态后再决定是否补发。",
  };
}

/**
 * Decodes an exact frame from a verified project video asset at `atTick` into a lossless PNG
 * and wraps it as an `OmniReference` verified via `ffprobe`.
 */
export async function extractExactFrameReference(
  videoPath: string,
  atTick: number,
  frameRate: FrameRate,
  outputPath: string,
  tools: MediaTools,
  signal?: AbortSignal,
): Promise<OmniReference> {
  if (frameToTick(1, frameRate) <= 0) throw Error("帧率无效。");
  // Match previewFrame's CFR hold. Seeking to a timeline sample between two
  // source timestamps would skip the displayed frame, even at the end of a clip.
  const { video } = await probeMedia(videoPath, tools, signal);
  if (!video) throw Error("承接参照缺少可验证的视频流。");
  const index = sourceFrameAtTick(atTick, video.frameRate);
  if (index >= video.frameCount) throw Error("承接参照源帧越界。");
  await publishNew(outputPath, ".png", signal, async (tempPath) => {
    await runMedia(tools.ffmpegPath, [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      ...LOCAL_INPUT_OPTIONS,
      "-i",
      videoPath,
      "-map",
      `0:${video.streamIndex}`,
      "-frames:v",
      "1",
      "-vf",
      `trim=start_frame=${index}:end_frame=${index + 1},setpts=PTS-STARTPTS,setsar=1,format=rgb24`,
      "-f",
      "image2",
      tempPath,
    ], signal);
  });
  const bytes = await readFile(outputPath);
  return readOmniReference(outputPath, "image/png", sha256Hex(bytes), tools, signal);
}

async function verifiedPath(point:{assetId:string;sha256:string}, resolve:ResolveMedia) {
  const path=await resolve(point.assetId);
  if (sha256Hex(await readFile(path))!==point.sha256) throw Error("端点视频已变化。");
  return path;
}

function findAdoptedTake(
  snapshot: ProjectSnapshot<TimelineDocument>,
  shotId: string,
): { take: ShotTake; asset: ProjectAsset } | undefined {
  const sel = snapshot.production.takeSelections.find((s) => s.shotId === shotId);
  if (!sel?.takeId) return undefined;
  const take = snapshot.production.takes.find((t) => t.id === sel.takeId);
  const asset = snapshot.assets.find((a) => a.id === take?.assetId && a.kind === "video");
  return take && asset ? { take, asset } : undefined;
}

function buildShotNarrativePrompt(
  snapshot: ProjectSnapshot<TimelineDocument>,
  shot: DirectorShot,
  continuityNote: string,
  offset = 0,
  fullShot = false,
): { prompt: string; revisionCardIds: string[] } {
  const outline = snapshot.film.outline!;
  const scene = outline.scenes.find((s) => s.id === shot.sceneId);
  const loc = outline.entities.find((e) => e.id === scene?.locationId);
  const beats = shot.beatIds
    .map((id) => outline.beats.find((b) => b.id === id))
    .filter((b): b is NonNullable<typeof b> => Boolean(b));
  const { visualStyle: style, motion } = shotStudio(snapshot, shot);
  const camera = motion ?? shot.cameraIntent;
  const cards = activeRevisionCards(snapshot, shot.id);
  const rehearsal = findPlan(snapshot, shot);

  const source=snapshot.film.writers?.entries.find(e=>"draft-"+e.requestId===outline.scriptRevision);
  const plan=snapshot.film.proposals.find(p=>p.id===snapshot.film.adoptedProposalId);
  const index=plan?.shots.findIndex(s=>s.id===shot.id)??-1;
  const adjustment=snapshot.film.writers?.staging;
  const draft=source&&"shots" in source.result&&source.result.round===2&&index>=0&&
    shot.beatIds.length===1&&outline.beats[index]?.id===shot.beatIds[0]
    ? (adjustment?.draftId===source.requestId?stagedDraft(source.result,adjustment.notes):source.result) : undefined;
  const look=draft ? writerArt(draft,index) : "";
  const event=eventPrompt(outline,shot);
  const cue=draft?.shots[index];
  const direction=cue ? replaceLegacyTiming(event,cue) : event;
  const beatLines = beats.map((b) => {
    if (b.kind === "dialogue") {
      const speaker = outline.entities.find((e) => e.id === b.speakerId)?.name ?? "角色";
      return `【对白】${speaker}说：“${b.text}”`;
    }
    return `【动作】${b.mustShowAction ?? b.text}`;
  });

  const parts = [
    style ? `视觉风格：${style}。` : "",
    `场次：${scene?.title ?? shot.sceneId}${loc ? `（地点：${loc.name}）` : ""}。`,
    `镜头类型：${shot.category ?? shot.title}${camera ? `，机位运动：${camera}` : ""}。`,
    ...(source?["一个连续镜头，不分屏，不叠加描述文字、字幕或配乐。保持同一角色与物件的外观和持物方向。"]:[]),
    look ? "本镜造型与光线："+look+"。" : "",
    continuityNote, source ? shotSecrets(outline,beats,direction) : direction,
    roomDirection(snapshot,shot,offset),
    fullShot && !offset ? propContinuity(snapshot,shot.id).direction : "",
    rehearsal ? rehearsalDirection(rehearsal.plan, offset) : "",
    (offset ? "整镜背景（仅续接锚点后尚未完成的动作）" : "必演叙事节拍") + "：\n" + beatLines.join("\n"),
    cards.length
      ? `导演修订要求（必须修正）：\n${cards.map((c) => `- ${c.actionInstruction}`).join("\n")}`
      : "",
  ].filter(Boolean);

  return {
    prompt: parts.join("\n"),
    revisionCardIds: cards.map((c) => c.id),
  };
}

function supportedModes(capability: ModelCapability): readonly string[] {
  if ((capability.scope.provider ?? "google") === "volcengine") {
    return capability.seedance?.modes ?? [];
  }
  return capability.omni?.modes ?? [];
}

function clampProviderDuration(rawSeconds: number, capability: ModelCapability, mode: OmniMode): number {
  const maxSec = (capability.scope.provider ?? "google") === "volcengine"
    ? (capability.seedance?.maxDurationSec ?? 12)
    : mode === "first-last" ? 10 : 15;
  return Math.max(3, Math.min(maxSec, Math.round(rawSeconds)));
}

/**
 * Compiles an R3 F06 continuity-aware generation plan for a director shot:
 * - `same-camera`: extracts the mapped final displayed frame from upstream adopted take as `first-frame`.
 * - `camera-switch`: carries adopted character/location/prop references (`references`) with fresh camera angle, WITHOUT locking upstream tail frame.
 * - `cross-scene`: resets spatial continuity to the new scene's adopted references.
 */
export async function compileShotContinuationPlan(
  snapshot: ProjectSnapshot<TimelineDocument>,
  shotId: string,
  capability: ModelCapability,
  resolveMedia: ResolveMedia,
  stagingDir: string,
  tools: MediaTools,
  options: { overrideUpstreamVideoPath?: { path: string; durationTick: number } } = {},
  signal?: AbortSignal,
): Promise<ContinuationPlan> {
  const proposal = currentDirectorProposal(snapshot.film);
  const outline = snapshot.film.outline;
  if (!proposal || !outline) throw new Error("请先采用当前剧本的导演分镜方案。");
  const idx = proposal.shots.findIndex((s) => s.id === shotId);
  if (idx < 0) throw new Error("目标镜头不存在于当前导演方案。");
  const shot = proposal.shots[idx]!;
  const prevShot = idx > 0 ? proposal.shots[idx - 1] : undefined;

  const continuityMode: ContinuationPlan["continuityMode"] = plannedContinuity(snapshot,shot,prevShot);

  const aspectRatio: "16:9" | "9:16" =
    snapshot.project.intent?.aspectRatio ?? (snapshot.timeline.height > snapshot.timeline.width ? "9:16" : "16:9");
  const modes = supportedModes(capability);
  const studio = shotStudio(snapshot, shot);
  if (studio.issues.length) throw Error(studio.issues.join("；"));
  const selectedCandidates = studio.references;
  const selected = { studioBasis: studio.basis, selectedReferenceIds: selectedCandidates.map(c => c.id) };


  await mkdir(stagingDir, { recursive: true });

  // 1. Same-camera relay: prefer exact upstream last frame as `first-frame`.
  if (continuityMode === "same-camera" && prevShot && prevShot.sceneId === shot.sceneId) {
    if (options.overrideUpstreamVideoPath) throw Error("新回片尚未采用和复核，禁止作为下一镜的依据。");
    const basis = continuityBasis(snapshot, shot.id);
    if (basis.previous.shotId !== prevShot.id || !modes.includes("first-frame")) throw Error("缺真实同机位承接依据或首帧槽。");
    const path = await resolveMedia(basis.previous.assetId);
    if (sha256Hex(await readFile(path)) !== basis.previous.sha256) throw Error("上游采用视频内容已变化。");
    {
      // Director IDs contain colons. Only use local filenames for temporary frames.
      const tailPng = join(stagingDir, `relay-${randomUUID()}.png`);
      const tailRef = await extractExactFrameReference(
        path,
        basis.sourceTick,
        basis.frameRate,
        tailPng,
        tools,
        signal,
      );
      const { prompt, revisionCardIds } = buildShotNarrativePrompt(
        snapshot,
        shot,
        "连戏模式：同机位顺接上一镜头末帧状态，保持人物站位、朝向、服饰与光线严格连续。", 0, true,
      );
      const durationSeconds = clampProviderDuration(ticksToSeconds(shot.durationTick), capability, "first-frame");
      return {
        shotId: shot.id,
        continuityMode,
        mode: "first-frame",
        prompt,
        durationSeconds,
        aspectRatio,
        ...selected, referenceCandidateIds: [],
        references: [tailRef],
        dependsOnShotId: prevShot.id,
        revisionCardIds,
      };
    }
  }

  // 2. Camera-switch or Cross-scene (or same-camera before upstream take exists): bind entity references without locking upstream tail frame.
  const maxRefImages = (capability.scope.provider ?? "google") === "volcengine" ? 4 : 6;
  const entityRefs: OmniReference[] = [];
  const usedCandidateIds: string[] = [];
  if (selectedCandidates.length > maxRefImages) throw Error("已选参考超出模型槽位，请明确精简后再确认。");
  for (const cand of selectedCandidates) {
    const asset = snapshot.assets.find((a) => a.id === cand.assetId && a.kind === "image");
    if (!asset) throw Error("已选参考素材缺失，请补图。");
    const path = await resolveMedia(asset.id);
    entityRefs.push(await readOmniReference(path, "image/auto", asset.sha256, tools, signal));
    usedCandidateIds.push(cand.id);
  }

  const mode: OmniMode = entityRefs.length > 0 && modes.includes("references")
    ? "references"
    : entityRefs.length >= 1 && modes.includes("first-frame") && !modes.includes("references")
      ? "first-frame"
      : "text";
  if (!modes.includes(mode)) {
    throw new Error(`当前视频模型未验证所需的「${mode}」生成模式。`);
  }

  const finalRefs = mode === "text" ? [] : mode === "first-frame" ? entityRefs.slice(0, 1) : entityRefs;
  if (finalRefs.length !== selectedCandidates.length) throw Error("无法发送所有选定参考，已阻止降级。");
  const continuityNote = continuityMode === "camera-switch"
    ? "连戏模式：同场切机位（正反打/景别切换），保持同一场景空间、角色服装道具与视线轴线一致，不锁定上一镜头尾帧构图。"
    : "连戏模式：跨场空间建立，按新场次环境与当前镜头变体参考建立画面。";
  const { prompt, revisionCardIds } = buildShotNarrativePrompt(snapshot, shot, continuityNote, 0, true);
  const durationSeconds = clampProviderDuration(ticksToSeconds(shot.durationTick), capability, mode);

  return {
    shotId: shot.id,
    continuityMode,
    mode,
    prompt,
    durationSeconds,
    aspectRatio,
    ...selected, referenceCandidateIds: mode === "text" ? [] : usedCandidateIds.slice(0, finalRefs.length),
    references: finalRefs,
    ...(continuityMode === "same-camera" && prevShot && prevShot.sceneId === shot.sceneId ? { dependsOnShotId: prevShot.id } : {}),
    revisionCardIds,
  };
}

/**
 * Compiles an honest partial reshoot plan (`seam-bridge` via `first-last` or `tail-extend` via `first-frame`).
 * Explicitly refuses when the configured provider capability lacks native frame-anchored generation,
 * never disguising an unconstrained full regeneration as a partial edit.
 */
export async function compilePartialReshootPlan(
  snapshot: ProjectSnapshot<TimelineDocument>,
  input: {
    readonly shotId: string;
    readonly reshootMode: PartialReshootMode;
    readonly splitAtFrame?: number;
    readonly nextShotId?: string;
    readonly instruction?: string;
  },
  capability: ModelCapability,
  resolveMedia: ResolveMedia,
  stagingDir: string,
  tools: MediaTools,
  signal?: AbortSignal,
): Promise<ContinuationPlan> {
  if (input.reshootMode === "local-comfy-control") {
    throw new Error("精细空间局部重绘/姿态受控重拍请使用本地 ComfyUI 3D 指导片工作流（不伪装为云端文本整段重抽）。");
  }
  const proposal = currentDirectorProposal(snapshot.film);
  const shot = proposal?.shots.find((s) => s.id === input.shotId);
  if (!proposal || !shot) throw new Error("待局部重拍的镜头不在当前已采用导演方案中。");

  const modes = supportedModes(capability);
  const frameTick = frameToTick(1, snapshot.timeline.frameRate);
  const aspectRatio: "16:9" | "9:16" =
    snapshot.project.intent?.aspectRatio ?? (snapshot.timeline.height > snapshot.timeline.width ? "9:16" : "16:9");
  const studio = shotStudio(snapshot, shot);
  if (studio.issues.length) throw Error(studio.issues.join("；"));
  const selectedCandidates = studio.references;
  const selected = { studioBasis: studio.basis, selectedReferenceIds: selectedCandidates.map(c => c.id) };
  await mkdir(stagingDir, { recursive: true });

  const same = input.reshootMode === "shot-endpoints";
  if (same || input.reshootMode === "seam-bridge") {
    if (!modes.includes("first-last")) {
      throw new Error("当前所选视频模型不支持首尾帧锚定（first-last），已拒绝伪装局部接缝重拍；请切换支持首尾帧的模型或使用本地剪辑叠化。");
    }
    const idx = proposal.shots.findIndex((s) => s.id === shot.id);
    const leftShotId = !same && idx > 0 ? proposal.shots[idx - 1]!.id : shot.id;
    const rightShotId = same ? shot.id : input.nextShotId ?? proposal.shots[idx + 1]?.id;
    const leftAdopted = findAdoptedTake(snapshot, leftShotId);
    const rightAdopted = rightShotId ? findAdoptedTake(snapshot, rightShotId) : undefined;
    if (!leftAdopted || !rightAdopted) {
      if (same) throw Error("本镜尚未采用视频，无法取本镜首尾实帧。");
      throw new Error("首尾帧接缝桥接需要相邻前后镜头均已有已采用视频片段，才能提取真实末帧与首帧。");
    }
    if (!same && (!idx || rightShotId !== proposal.shots[idx + 1]?.id)) throw Error("请核实桥接前后镜。");
    if (same && (input.nextShotId || input.splitAtFrame !== undefined)) throw Error("本镜重拍不能混用相邻镜或续拍起点。");
    const left = displayEndpoint(snapshot,leftShotId,same ? "first" : "last");
    const right = displayEndpoint(snapshot,rightAdopted.take.shotId,same ? "last" : "first");
    const seconds = ticksToSeconds(same ? left.outputFrames * frameTick : shot.durationTick);
    const durationSeconds = clampProviderDuration(seconds, capability, "first-last");
    if (same && Math.abs(durationSeconds-seconds)>1e-6) throw Error("本镜实际长度与模型支持的整数秒范围不符，不能静默改时长。");
    const leftTail = await extractExactFrameReference(
      await verifiedPath(left,resolveMedia),
      left.sourceTick,
      snapshot.timeline.frameRate,
      join(stagingDir, `seam-first-${randomUUID()}.png`),
      tools,
      signal,
    );
    const rightHead = await extractExactFrameReference(
      await verifiedPath(right,resolveMedia),
      right.sourceTick,
      snapshot.timeline.frameRate,
      join(stagingDir, `seam-last-${randomUUID()}.png`),
      tools,
      signal,
    );
    if (same && leftTail.sha256 === rightHead.sha256) throw Error("本镜首尾实帧完全相同，请核对动作与裁点。");
    const { prompt, revisionCardIds } = buildShotNarrativePrompt(
      snapshot,
      shot,
      (same ? "沿用本镜首尾两帧，保持机位、物件、服饰材质和照明连续。" : "局部重拍（首尾帧接缝桥接）：严格从首帧动作自然过渡到尾帧构图。") +
        (input.instruction?.trim() ? "附加修正：" + input.instruction.trim() : ""),
    );
    return {
      shotId: shot.id,
      continuityMode: "same-camera",
      mode: "first-last",
      prompt,
      durationSeconds,
      aspectRatio,
      ...selected, referenceCandidateIds: [],
      references: [leftTail, rightHead],
      revisionCardIds,
    };
  }

  // tail-extend: preserve first N frames of current adopted take and reshoot from frame N onward via `first-frame`.
  if (input.reshootMode !== "tail-extend") throw Error("未知重拍方式。");
  if (!modes.includes("first-frame")) {
    throw new Error("当前所选视频模型不支持首帧续拍（first-frame），已拒绝伪装局部后半段重拍。");
  }
  const currentAdopted = findAdoptedTake(snapshot, shot.id);
  if (!currentAdopted) {
    throw new Error("后半段续拍需要先为当前镜头选定基础候选片段。");
  }
  const splitFrame = input.splitAtFrame;
  if (splitFrame === undefined || !Number.isSafeInteger(splitFrame) || splitFrame < 1) throw Error("请选择镜内续拍起始帧。");
  const anchor = displayEndpoint(snapshot,shot.id,splitFrame);
  const totalFrames = anchor.outputFrames;
  if (splitFrame >= totalFrames) throw Error("续拍起始帧越界。");
  const anchorRef = await extractExactFrameReference(
    await verifiedPath(anchor,resolveMedia),
    anchor.sourceTick,
    snapshot.timeline.frameRate,
    join(stagingDir, `tail-anchor-${randomUUID()}.png`),
    tools,
    signal,
  );
  const remainingSec = Math.max(3, ticksToSeconds((totalFrames - splitFrame) * frameTick));
  const { prompt, revisionCardIds } = buildShotNarrativePrompt(
    snapshot,
    shot,
    `局部重拍（自第 ${splitFrame} 帧锚点向后续拍）：保持锚点帧人物姿态与场景光线自然延续。${input.instruction?.trim() ? `附加修正：${input.instruction.trim()}` : ""}`,
    ticksToSeconds(splitFrame * frameTick),
  );
  return {
    shotId: shot.id,
    continuityMode: "same-camera",
    mode: "first-frame",
    prompt,
    durationSeconds: clampProviderDuration(remainingSec, capability, "first-frame"),
    aspectRatio,
    ...selected, referenceCandidateIds: [],
    references: [anchorRef],
    revisionCardIds,
  };
}
