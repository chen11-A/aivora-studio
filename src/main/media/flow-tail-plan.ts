import { finalDirectorReview } from "../jobs/final-director-review";
import { hasTailAction, techniqueLine } from "../../shared/technique-line";
import { inspectLockedVideo } from "./locked-tail-video";
import { describeTailEdit, editProblem, type TailEdit } from "../../shared/tail-edit";
import { isEpisodeFrozen } from "../../shared/rework-impact";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compileContactAction, sampleContactAction } from "../../shared/contact-action";
import { retainedReviewIssue } from "../../shared/contact-observation";
import { tailWindow } from "../../shared/reading-plan";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { GenerationPlan } from "../../shared/types/jobs";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { resolveConfinedMediaPath } from "./media-protocol";
import { assertRealContactMedia } from "./spatial-origin";

const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
export type TailInput = { side?: "left" | "right"; flowSec: number; lastPath: string; takeId: string; sourceSha: string; edit?: TailEdit; calibrationSha?: string };
const lastFile = "03-last_frame.png";
export const localLastFrame = (manifest: string) => path.join(path.dirname(manifest), lastFile);

export function tailTiming(shot: Shot, flowSec: number, side?: TailInput["side"], edit?: TailEdit) {
  const beats = shot.performanceSheet?.beats ?? [];
  if (beats.length < 3 || ![3, 4].includes(flowSec)) throw new Error("请选择 3 或 4 秒，并使用至少三拍的表演单。");
  let last = 0;
  const parsed = beats.map(b => {
    const range = b.timeRange.trim().match(/^(\d+(?:\.\d+)?)\s*(?:s|秒)?\s*[-–—~～至到]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)?$/i);
    if (!range || Number(range[1]) !== last || !(Number(range[2]) > last) || !b.action.trim())
      throw new Error("表演单节拍不连续，无法锁定前段。");
    const start = last;
    last = Number(range[2]);
    return { start, end:last, action:b.action.trim() };
  });
  const [move, hold] = parsed.slice(-2);
  if (last !== shot.durationSec || !move || !hold || (shot.playbackRate ?? 1) !== 1 || shot.trimInSec ||
      (shot.trimOutSec && shot.trimOutSec !== last) || shot.freezeTailSec || last - move.start > flowSec)
    throw new Error("末两拍补拍仅支持原速、未裁切且末段不长于所选回片时长的镜头。");
  const action = compileContactAction(shot);
  const from = sampleContactAction(action, move.start);
  const to = sampleContactAction(action, hold.start);
  const end = sampleContactAction(action, last);
  const dx = to.pullCm - from.pullCm;
  const continuous = !action.steps.some(s => s.kind==="release" && s.endSec>move.start);
  const line = continuous && action.insert && from.pinch === 1 && dx > 0 && end.pullCm === to.pullCm && end.pinch === 1 &&
    !action.gaps.length ? {
      distanceCm: Number(dx.toFixed(2)), visibleCm: Number(end.exposureCm.toFixed(2)), paperCm:12,
    } : null;
  if (settingsDirectionMismatch(shot,side,edit)) throw Error("抽向与已保存的手部入画方向不同，当前简模无法同时核对。请先核实方向。");
  if (side !== undefined) {
    if (!line || action.direction === "up" || !["left", "right"].includes(side))
      throw new Error("手纸预演尚未形成连续水平抽取和停留，请先核对表演单。");
    const conflict = side === "left" ? /(?:朝|向|往)(?:画面|画|屏幕)?右/ : /(?:朝|向|往)(?:画面|画|屏幕)?左/;
    if (conflict.test(move.action)) throw new Error("所选预演方向与表演单不一致，请先核对。");
  }
  // The clip is assembled on frame boundaries. 2.1s at 24fps means 51
  // retained frames and 45 new frames, of which 12 should be stationary.
  const frame = (seconds: number) => Math.ceil(seconds * 24 - 1e-8);
  const first = frame(move.start);
  const count = frame(last) - first;
  if (first < 1 || frame(hold.start) <= first || frame(hold.start) >= frame(last))
    throw new Error("末两拍需要分别占用至少一帧。");
  const issue = edit && editProblem(shot,flowSec,edit);
  if (issue) throw Error(issue);
  const native = edit?.mode === "native" ? edit : null;
  const clock = (seconds: number) => Number((native ?
    (native.startFrame + frame(seconds) - first) / 24 : flowSec * (frame(seconds) - first) / count).toFixed(native ? 3 : 2));
  const origin = native ? Number((native.startFrame / 24).toFixed(3)) : 0;
  const at = clock(hold.start);
  // Absolute times inside prose must follow the tail-only clock too. Do not guess
  // whether "0.5秒" means an instant or a duration in an unqualified sentence.
  function retime(text: string) {
    return text.replace(/(直到|持续|保持|停留|停顿|用时|至|到|从|于|在|第)?\s*(\d+(?:\.\d+)?)\s*(?:秒|s\b)/gi,
      (_, cue: string | undefined, value: string) => {
        const timestamp = Number(value);
        const span = last - move!.start;
        const duration = cue && ["持续","保持","停留","停顿","用时"].includes(cue);
        const delta = duration ? timestamp : timestamp - move!.start;
        if (delta < 0 || delta > span + 1e-6 || !cue)
          throw new Error("末两拍动作正文含无法换算的秒数。请仅在节拍时间栏标注起止时间。");
        const amount=native ? delta : Number((flowSec * delta / span).toFixed(2));
        return cue + (duration ? amount : clock(timestamp)) + "秒";
      });
  }
  const prompt = [
    (edit ? "单一镜头，不切镜。" : "")+"从首图当前状态直接继续，保持相同取景、焦点、光线和背景，一次连续动作抵达尾图。",
    ...(origin ? ["0–" + origin + "秒，维持首图姿态，暂不移动。"] : []),
    origin + "–" + at + "秒，" + retime(move.action), at + "–" + flowSec + "秒，" + retime(hold.action),
    ...(line ? ["以首尾图为准，手指与纸同步沿页" + (side ? side === "left" ? "向画左" : "向画右" : "") +
      "滑动，参考位移约 " + line.distanceCm +
      " 厘米，最后露出约 " + Math.round(100 * line.visibleCm / line.paperCm) + "%，其余仍在书页下。"] : []),
    ...(native ? ["在第" + at + "秒前完成位移并达到目标尾图状态，保持到视频结束。"] : []),
    "画面无字幕、无水印。",
  ].join("\n");
  return { ...(edit ? {edit, cut: describeTailEdit(edit,flowSec,move.start,last,hold.start)} : {}), lockedBeats: beats.length - 2, lockUntilSec:move.start, holdFromSec:hold.start,
    durationSec:last, flowSec, contact:line, ...(side ? {side} : {}), prompt };
}

function readPng(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size < 33 || stat.size > 20 * 1024 * 1024) throw new Error("请选择 20 MB 以内的本地 PNG 图。");
  const bytes = readFileSync(file);
  if (bytes.subarray(0,8).toString("hex") !== "89504e470d0a1a0a" || bytes.toString("ascii",12,16) !== "IHDR")
    throw new Error("目标尾图需要 PNG 格式。");
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!height || !width || Math.max(width,height)>16384 || width * height > 24000000) throw new Error("图片尺寸超出限制。");
  return { bytes, ratio: width / height };
}

export function tailSource(ws: ProjectWorkspace, shot: Shot, source: Pick<TailInput, "takeId" | "sourceSha">) {
  const take = ws.takes.find(t => t.id === source.takeId && t.shotId === shot.id &&
    t.kind === "video" && !t.rejected && t.mediaSha256 === source.sourceSha);
  if (take?.candidateReview) {
    const issue=retainedReviewIssue(ws.project.id,shot,take,tailWindow(shot)?.locked ?? 0);
    if (issue) throw Error(issue);
  }
  const file = take?.mediaPath && resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
  if (!file || !take?.mediaSha256 || sha256FileSyncChunked(file) !== take.mediaSha256)
    throw new Error("当前视频版本无效或素材已改变。");
  assertRealContactMedia(ws, take.mediaSha256, "video");
  return { file, take };
}

export async function replaceWithTail(ws: ProjectWorkspace, shot: Shot, plan: GenerationPlan, files: Map<string, Buffer | string>,
  manifestFile: string, settings: TailInput) {
  if (!plan.flowExportOnly || !plan.usedPerformanceSheet || !plan.lockedInput.performanceSheetDigest ||
      plan.modelId !== "gemini-omni-1.2-flash") throw new Error("请从本地 Flow 入口核准表演单后重试。");
  if (shot.locked || isEpisodeFrozen(ws,shot.episodeId)) throw Error("镜头或本集已冻结，请先核对编辑范围。");
  const { file, take } = tailSource(ws, shot, settings);
  const { prompt: motion, ...timing } = tailTiming(shot, settings.flowSec, settings.side,settings.edit);
  const sheet = shot.performanceSheet!;
  const notes = plan.editOnlyNotes ?? [];
  const keeps = [...new Set(sheet.keepConstraints.map(c => c.trim()).filter(c => c && !notes.includes(c)))];
  const rows = new Set(motion.split(/\r?\n/).map(line => line.trim()));
  const extra = keeps.filter(c => !rows.has(c) && !hasTailAction(motion, c));
  if (sheet.technique) {
    const instruction = sheet.technique.instruction.trim();
    const line = techniqueLine(sheet.technique);
    if (!hasTailAction(motion, instruction) && !rows.has(instruction) && !rows.has(line) &&
        !extra.some(c => c === instruction || c === line)) extra.push(line);
  }
  if (extra.some(c => /(?:\d+(?:\.\d+)?|[一二两三四五六七八九十半]+)\s*(?:秒|s\b|帧)/iu.test(c)))
    throw Error("守恒或技法含原片时码，不能直接用于末段。请先确认目标时钟并调整表演单。");
  const prompt = ["[单镜表演单 · 仅末段]", motion, ...extra].join("\n");
  if (notes.some(n => n && prompt.includes(n))) throw Error("末段仍包含后期字幕说明，请核对节拍。");
  // The two PNGs are source-cut and target images, never character/prop reference slots.
  const issue = finalDirectorReview(shot, "video", prompt, [], plan.lockedInput.negativePrompt, notes, ws);
  if (issue) throw Error(issue);
  const goal = readPng(settings.lastPath);
  assertRealContactMedia(ws, sha(goal.bytes), "image");
  const ff = await probeFfmpegStatus();
  if (!ff.ffmpegPath || !ff.ffprobePath) throw new Error("需要本机 FFmpeg 才能锁定前段。");
  const safe = ["-v","error","-protocol_whitelist","file","-format_whitelist","mov,matroska,webm"];
  const { stdout } = await runMediaBinary(ff.ffprobePath, [...safe,"-select_streams","V:0","-show_entries",
    "stream=avg_frame_rate,r_frame_rate,duration,nb_frames","-of","json",file]);
  const meta = JSON.parse(stdout).streams?.[0];
  const count = Math.round(timing.durationSec * 24);
  if (!meta || meta.avg_frame_rate !== "24/1" || meta.r_frame_rate !== "24/1" ||
      Number(meta.nb_frames) !== count || !Number.isFinite(Number(meta.duration)) || Math.abs(Number(meta.duration) - timing.durationSec) > 0.001)
    throw new Error("目前仅支持与镜头等长、24 帧/秒的完整原片。");
  if (settings.edit) {
    const inspected = await inspectLockedVideo(ff.ffprobePath,file,true);
    if (inspected.count!==count) throw Error("实帧数与标定时间轴不一致。");
  }
  const index = Math.ceil(timing.lockUntilSec * 24 - 1e-8) - 1;
  if (take.inkProtection === null || (take.inkProtection && (take.inkProtection.candidateSha !== take.mediaSha256 || take.inkProtection.count !== count ||
      index + 1 < take.inkProtection.endExclusive))) throw Error("本次补拍会进入已保留区间或来源不符，请重选动作和底片。");
  const temp = mkdtempSync(path.join(tmpdir(),"aivora-contact-"));
  try {
    const startName = "02-first_frame.png";
    const start = path.join(temp,startName);
    await runMediaBinary(ff.ffmpegPath, [...safe,"-nostdin","-i",file,"-vf","select=eq(n\\," + index + ")","-frames:v","1",start]);
    const first = readPng(start);
    assertRealContactMedia(ws, sha(first.bytes), "image");
    if (Math.abs(first.ratio / goal.ratio - 1) > 0.01 || first.bytes.equals(goal.bytes))
      throw new Error("首尾图相同或画幅不一致，请重新选择同机位目标。");
    if (sha256FileSyncChunked(file) !== take.mediaSha256) throw new Error("原片已改变，请重新预览。");
    const base = JSON.parse(String(files.get(manifestFile)));
    const images = [first,goal].map(({bytes}, i) => ({file:i ? lastFile : startName,
      role:i ? "last_frame" : "first_frame", sha256:sha(bytes), sourceSha256:sha(bytes), compressed:false}));
    const nativeVideo = { promptFile:"01-提示词.txt",manifestFile,firstFrameFile:startName,promptSha256:sha(prompt),
      spatialUse:"none" as const };
    const tail = { ...timing, ...(settings.calibrationSha ? {calibrationSha:settings.calibrationSha} : {}), takeId:take.id, sourceSha:take.mediaSha256, version:take.versionNumber, firstFrameIndex:index };
    const binding = {...base.binding, lines:prompt.split("\n").length, upstreamShotId:null, upstreamTakeId:null,
      sourcePlanSha:base.binding.inputSha256, tail };
    binding.inputSha256 = sha(JSON.stringify([binding.sourcePlanSha,tail,images,sha(prompt)]));
    files.clear();
    files.set(nativeVideo.promptFile,prompt);
    files.set(startName,first.bytes);
    files.set(lastFile,goal.bytes);
    files.set(manifestFile,JSON.stringify({ ...nativeVideo,binding,images,model:plan.modelId,
      durationSec:timing.flowSec,aspectRatio:base.aspectRatio,firstFrameSource:"保留段最后一帧",
      notice:timing.edit ? "仅补拍末两拍，拼接为静音候选。未发出网页请求。"+timing.cut :
        "仅补拍末两拍。回片按时长适配并拼接为静音候选，原片与声音保持不变。未上传预演或视频。" },null,2));
    return { nativeVideo, tail };
  } finally { rmSync(temp,{recursive:true,force:true}); }
}

// A mirrored book keeps the two fingers and the paper together. It cannot
// establish a movement that crosses the hand's entrance side.
function settingsDirectionMismatch(shot:Shot,side:TailInput["side"],edit?:TailEdit) {
  if (!side || !edit) return false;
  const opposite=side==="left"?"右":"左";
  return shot.performanceSheet?.keepConstraints.some(text=>text==="手部入画方向：手从画"+opposite+"进入");
}
