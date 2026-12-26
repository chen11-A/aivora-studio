import { inkTextIssue } from "../../shared/reading-plan";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { firstInkFrame, InkComparisonSchema, type InkProtection } from "../../shared/paper-protection";
import { describeInkReading, PaperInkSchema } from "../../shared/paper-ink";
import { isEpisodeFrozen } from "../../shared/rework-impact";
import type { V3DesktopApiMethods } from "../../shared/types/v3-ipc";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { putInkProtection } from "../storage/ink-protection";
import type { ProjectStore } from "../storage/project-store";
import { tailTiming } from "./flow-tail-plan";
import { decodeInkPrefix } from "./ink-comparison";
import { resolveConfinedMediaPath } from "./media-protocol";
import { renderPaperInk, saveInkCandidate } from "./paper-ink";

type Request = Parameters<V3DesktopApiMethods["retakeVideoSegment"]>[0];

export async function prepareInkCandidate(projects: ProjectStore, input: Request) {
  if (input.replacementFilePath !== undefined || (input.paperInk !== undefined && input.paperComparison !== undefined))
    throw Error("纸面操作不能与替换视频或其他操作同时提交。");
  const { projectId, shotId } = input;
  const compare = input.paperComparison === undefined ? undefined : InkComparisonSchema.parse(input.paperComparison);
  const ink = input.paperInk === undefined ? undefined : PaperInkSchema.parse(input.paperInk);
  const expected = compare ?? ink;
  if (!expected) throw Error("缺少纸面标记与保护依据。");
  const { takeId, sha, episodeId } = expected;
  const original = projects.openProject(projectId);
  const revision = original.shots.find(s => s.id === shotId)?.updatedAt;
  const resolve = () => {
    const ws = projects.openProject(projectId);
    const target = ws.shots.find(s => s.id === shotId && s.episodeId === episodeId);
    if (ws.project.id !== projectId || ws.dirPath !== original.dirPath || !target ||
        target.updatedAt !== revision || target.locked || isEpisodeFrozen(ws, episodeId))
      throw Error("作品、分集或镜头已变化、锁定或冻结，请重新检查。");
    const find = (id: string, digest: string) => {
      const t = ws.takes.find(v => v.shotId === shotId && v.id === id && v.kind === "video");
      const file = t && resolveConfinedMediaPath(ws.dirPath, t.mediaPath);
      if (!t || t.rejected || !file || t.mediaSha256 !== digest || t.inkProtection === null ||
          lstatSync(file).size > 256 * 1024 * 1024 || sha256FileSyncChunked(file) !== digest)
        throw Error("视频来源已改变、证据损坏或文件超出 256 MB，请重新选择。");
      return { file, take: t };
    };
    const candidate = find(takeId, sha);
    if (candidate.take.isSelected || target.selectedVideoTakeId === takeId)
      throw Error("当前版本已被采用，请重新打开候选。");
    return { ...candidate, target, find, ws };
  };
  if (compare) {
    if (input.inSec !== 0 || input.outSec !== 0) throw Error("补登记不能提交改画区间。");
    const pair = () => {
      const { take, target, file, find } = resolve();
      const earlier = find(compare.sourceTakeId, compare.sourceSha);
      if (take.inkProtection !== undefined || earlier.take.versionNumber >= take.versionNumber ||
          sha === compare.sourceSha) throw Error("仅可选择同镜更早版本，为缺少依据的候选补登记。");
      // Use the currently approved shot timing as a lower bound, never a label on the take.
      const plan = tailTiming(target, 4);
      const count = Math.round(plan.durationSec * 24);
      if (Math.abs(count - plan.durationSec * 24) > 1e-6) throw Error("镜头时长未落在整帧。");
      const minimum = Math.max(Math.ceil(plan.lockUntilSec * 24 - 1e-8), earlier.take.inkProtection?.endExclusive ?? 0);
      return { file, source: earlier.file, minimum, count };
    };
    const before = pair();
    const end = await decodeInkPrefix(before.source, before.file, before.count, before.minimum);
    if (!isDeepStrictEqual(pair(), before)) throw Error("解码期间原片已变化，请重新核对。");
    const result: InkProtection = { origin: "decoded-match", sourceTakeId: compare.sourceTakeId,
      sourceSha: compare.sourceSha, candidateSha: sha, count: before.count, fps: 24, start: 0, endExclusive: end };
    if (compare.confirm === undefined) return { ok: true, inkProtection: result,
      message: "两版开头连续 " + end + " 帧相同。仅证明画面相同，请本人核对底片及原计划。尚未保存。" };
    if (!isDeepStrictEqual(result, compare.confirm)) throw Error("两次核对结果不同，请重新预览。");
    projects.withProjectDb(projectId, db => db.transaction(() => {
      putInkProtection(db, shotId, result, takeId);
    }));
    return { ok: true, workspace: projects.openProject(projectId), message: "已登记保护依据，未修改画面、选版或原声。" };
  }

  if (!ink || input.inSec !== ink.keys[0]!.frame / 24 || input.outSec !== (ink.keys.at(-1)!.frame + 1) / 24)
    throw Error("叠字区间与关键帧不符。");
  const source = () => {
    const current = resolve();
    if (ink.glass && current.target.updatedAt !== ink.glass.shotRevision)
      throw Error("镜头或文字要求与店标预览版本不同，请重新预览。");
    const issue = inkTextIssue(current.target, ink.text);
    if (issue) throw Error(ink.glass ? issue.replace("纸面叠字", "玻璃店标") : issue);
    const lock = current.take.inkProtection;
    const first = firstInkFrame(lock, sha);
    if (!lock || !isDeepStrictEqual(lock, ink.protection) || lock.count !== ink.count ||
        ink.keys.some(k => k.frame < first || k.frame >= lock.count))
      throw Error("保护依据已变或标记进入保留区，请重新打开。");
    return current;
  };
  const { file } = source();
  let readingNote = "";
  const added = await renderPaperInk(file, ink, (out, reading) => {
    const current = source();
    if (current.file !== file) throw Error("候选路径已改变。");
    const digest = sha256FileSyncChunked(out);
    if (current.ws.takes.some(t => t.shotId === shotId && t.kind === "video" && t.mediaSha256 === digest))
      throw Error("本镜已有相同合成结果，请查看版本列表。");
    const saved = saveInkCandidate(current.ws.dirPath, out, digest, !!ink.glass);
    const id = "tk_" + randomUUID().replaceAll("-", "").slice(0, 10);
    const next: InkProtection = { sourceTakeId: takeId, sourceSha: sha, candidateSha: digest, fps: 24,
      count: ink.count, origin: "paper-ink", start: 0, endExclusive: ink.protection.endExclusive, reading };
    readingNote = "空回贴 " + ink.count + " 帧均与映射源帧像素一致。" + describeInkReading(reading, !!ink.glass);
    const metadata = JSON.stringify({ ...ink, alpha: undefined, reading });
    const label = (ink.glass ? "本地玻璃店标" : "本地纸面叠字") + " · 来源 " + takeId + " · 保留前 " + next.endExclusive + " 帧 · " + readingNote;
    const now = new Date().toISOString();
    projects.withProjectDb(projectId, db => db.transaction(() => {
      db.run(`INSERT INTO takes(id,shot_id,kind,version_number,media_path,media_sha256,prompt_snapshot,
        provider_info,is_selected,duration_sec,created_at)
        SELECT ?,?, 'video', COALESCE(MAX(version_number),0)+1,?,?,?,?,0,?,?
        FROM takes WHERE shot_id=? AND kind IN ('image','video')`,
        id, shotId, saved.mediaPath, digest, metadata, label, ink.count / 24, now, shotId);
      putInkProtection(db, shotId, next, id);
      db.run("UPDATE projects SET updated_at=? WHERE id=?", now, projectId);
    }));
    return id;
  });
  return { ok: true, takeId: added, workspace: projects.openProject(projectId),
    message: "仅新增候选，原选版和原声不变。" + readingNote };
}
