import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { rehearsalScope } from "../../shared/preview-timeline";
import { rankRetakeWindows } from "../../shared/retake-ranking";
import { frameAt, pairedTrials, releasedFrames, trialAttempts, trialBounds } from "../../shared/retake-trials";
import type { RetakeChoice, RetakePlan, RetakeStep, RetakeStyle, RetakeTrial } from "../../shared/retake-window";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { projectFileIdentity } from "../storage/project-file-identity";
import type { ProjectStore } from "../storage/project-store";
import { probeFfmpegStatus } from "./ffmpeg-locator";
import { readFrameClock } from "./frame-clock";
import { discardTrials, inspectChoice, replaceChoices, signatures, stride } from "./retake-picker";
import { bindRetakeSource } from "./retake-source";
import { checkTrialCues, needsSceneSoundCheck, previewCut, trialSound, trialVideo } from "./retake-trial-preview";

type Step = Extract<RetakeStep, { kind: "rehearse" }>;
type Pick = { plan: RetakePlan; choice: RetakeChoice; binding: ReturnType<typeof bindRetakeSource> };
const styles: RetakeStyle[] = ["保留犹豫", "直接成功"];

function checkStep(ws: ProjectWorkspace, shot: Shot, step: Step) {
  if (step.scope !== rehearsalScope(ws, shot.episodeId, shot.id) || ws.archiveRescue || ws.readOnlyReason)
    throw Error("试排的作品、版本或声音依据已变，请重读。");
  if (!Array.isArray(step.sources) || !step.sources.length || step.sources.length > ws.takes.length ||
      step.sources.some(s => !s?.takeId || s.confirmedLocalUse !== true) ||
      new Set(step.sources.map(s => s.takeId)).size !== step.sources.length ||
      typeof step.action !== "string" || !step.action.trim() || step.action.length > 60)
    throw Error("请明确本次动作和允许本机试排的版本。");
  if (!Array.isArray(step.cues) || step.cues.length > 2 ||
      step.cues.some(c => !c || !["contact", "motion"].includes(c.event) || !Number.isSafeInteger(c.baseFrame)) ||
      new Set(step.cues.map(c => c.event)).size !== step.cues.length)
    throw Error("可分别标记一次接触和带动，底片帧号从 1 数。");
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "未能核对补片。";
}

function assertWindow(pick: Pick) {
  const { choice, binding, plan } = pick;
  const approved = binding.trial;
  if (!approved || !binding.source || binding.source.takeId !== plan.takeId || approved.id !== plan.attemptId ||
      approved.action !== plan.action || plan.window.first < 1 ||
      plan.window.first + choice.length - 1 > choice.frames)
    throw Error("试排动作和来源不一致。");
  const release = releasedFrames(approved, choice, !!approved.localUse);
  if (plan.window.first < release.first || plan.window.first + choice.length - 1 > release.last)
    throw Error("选窗越过获批片段，未使用该版本。");
}

export async function rehearseRetakes(key: string, step: Step | Extract<RetakeStep, { kind: "discard" }>,
  projects: ProjectStore, ws: ProjectWorkspace, shot: Shot, base: Take, baseAbs: string,
  inSec: number, outSec: number, checkRetake: () => void) {
  if (step.kind === "discard") return discardTrials(key, step.tokens);
  checkStep(ws, shot, step);
  const identity = projectFileIdentity(ws.dirPath);
  const baseSha = base.mediaSha256?.toLowerCase();
  if (!baseSha || baseSha !== sha256FileSyncChunked(baseAbs))
    throw Error("底片没有可复核的来源摘要。");
  checkRetake();
  replaceChoices(key, []);
  const { ffprobePath: ffprobe, ffmpegPath: ffmpeg } = await probeFfmpegStatus();
  if (!ffprobe || !ffmpeg) throw Error("试排需要本机 FFmpeg 和 FFprobe。");
  const tools = { ffprobe, ffmpeg };
  const clock = await readFrameClock(ffprobe, baseAbs);
  const cut = previewCut(shot, clock, inSec, outSec);
  const retained = (await signatures(ffmpeg, baseAbs, clock.count, cut.start + 1, cut.end))
    .subarray(cut.start * stride, cut.end * stride);
  const gaps: string[] = [];
  const candidates: Pick[] = [];
  const verifyContext = () => {
    checkRetake();
    const current = projects.openProject(ws.project.id);
    if (current.readOnlyReason || current.archiveRescue || current.dirPath !== ws.dirPath ||
        projectFileIdentity(current.dirPath) !== identity ||
        rehearsalScope(current, shot.episodeId, shot.id) !== step.scope)
      throw Error("试排期间审片、声源、裁点或转场发生变化，未沿用旧选择。");
  };
  for (const source of step.sources) {
    const take = ws.takes.find(t => t.id === source.takeId && t.shotId === shot.id);
    if (!take) throw Error("试排来源已不属于本镜。");
    const version = take.versionNumber;
    const { issue, list, limited } = trialAttempts(ws.project.id, shot, take, base);
    const attempts = list.filter(a => a.action === step.action);
    if (issue || !attempts.length) {
      gaps.push("V" + version + " · " + (issue ?? "没有这次动作的成功记录。"));
      continue;
    }
    let choice: RetakeChoice | undefined;
    let whole: Buffer | undefined;
    const all = take.candidateReview!.verdict!.attempts!;
    for (const a of attempts) {
      const attemptNumber = all.findIndex(row => row.id === a.id) + 1;
      const label = "V" + version + " 第 " + attemptNumber + " 次";
      try {
        const binding = bindRetakeSource(projects, ws, shot, base, { source }, a);
        choice ??= await inspectChoice(ffprobe, clock, binding.file, inSec, outSec, binding);
        const release = releasedFrames(a, choice, limited);
        let patch = whole;
        for (const style of styles) {
          if (style === "保留犹豫" && a.pauseFrom == null) continue;
          try {
            const { window, visible } = trialBounds({ shot, shots: ws.shots, choice, style, cues: step.cues,
              attempt: a, all, limited });
            if (!patch) {
              const decoded = await signatures(ffmpeg, binding.file, choice.frames, release.first, release.last);
              if (sha256FileSyncChunked(binding.file) !== binding.digest)
                throw Error("读取接点期间补片变化，请重读后再试。");
              patch = decoded;
            }
            if (!limited) whole = patch;
            const rank = rankRetakeWindows(retained, patch, stride, choice.targetFirst - cut.start, choice.length,
              window, visible)[0]!;
            const pick: Pick = { binding, choice: { ...choice, token: randomUUID(), previewRange: { first:cut.start + 1, last:cut.end } },
              plan: { style, version, takeId: take.id, attemptId: a.id, attemptNumber, limited, action: a.action, rank,
                window: { ...window, first: rank.first }, contact: frameAt(a.contact, clock.fps), motion: frameAt(a.motion, clock.fps) } };
            assertWindow(pick);
            candidates.push(pick);
          } catch (error) { gaps.push(label + " · " + style + " · " + message(error)); }
        }
      } catch (error) { gaps.push(label + " · " + message(error)); }
    }
  }
  verifyContext();
  // Same target length and no internal cuts for all variants. Score only
  // retained actual neighbours, then prefer the earlier start for equal scores.
  candidates.sort((a, b) => a.plan.rank.difference - b.plan.rank.difference ||
    a.plan.rank.first - b.plan.rank.first || a.plan.version - b.plan.version);
  const chosen = pairedTrials(candidates);
  for (const style of styles) {
    if (!chosen.some(c => c.plan.style === style)) gaps.push(style + (style === "保留犹豫" ? " · 缺已核且能完整保留停顿的原速窗。" :
      " · 未找到完整成功且符合停顿与声点要求的原速窗。"));
  }
  if (!chosen.length) return { ok: false, message: gaps.join("\n") };
  const dir = await mkdtemp(path.join(tmpdir(), "aivora-shot-trial-"));
  try {
    const sound = await trialSound(tools, dir, ws, shot, baseAbs, clock, cut.duration);
    const crossShot = needsSceneSoundCheck(shot, ws.shots);
    checkTrialCues(step.cues, sound.spans, cut.start, clock.fps, crossShot);
    const label = sound.label + (crossShot ? "。相邻镜头有声音先行或延续，仅试听本镜，请回整场核对" : "");
    const clips: RetakeTrial[] = [];
    const selected: Parameters<typeof replaceChoices>[1] = [];
    for (const pick of chosen) {
      const { binding, plan, choice } = pick;
      const verify = () => {
        verifyContext();
        sound.verify();
        assertWindow(pick);
      };
      binding.verify();
      verify();
      const videoUrl = await trialVideo(tools, dir, clips.length, baseAbs, binding.file, cut, sound, choice, plan);
      selected.push({ choice, file: binding.file, base: baseAbs, binding, patchSha: binding.digest,
        baseSha, trial: { plan, verify } });
      clips.push({ ...plan, choice, videoUrl });
    }
    for (const item of selected) {
      item.trial!.verify();
      item.binding!.verify();
      if (sha256FileSyncChunked(item.file) !== item.patchSha) throw Error("试排期间补片内容变化，请重新选择。");
    }
    replaceChoices(key, selected);
    return { ok: true, trials: { clips, ranked: candidates.map(c => c.plan), gaps,
      durationSec: cut.duration, sound: label }, message: "试排只供核对，尚未保存候选。" };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
