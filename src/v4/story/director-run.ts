import { canonicalJson } from "../core/json";
import type { WriterEntry } from "./writer-session";
import type { WriterDraft, WriterRound, WriterShot } from "./writers-room";
import { checkCues } from "./shot-cues";

export type DirectorRunState = {
  state: "run" | "ready" | "blocked";
  next?: WriterRound;
  reason: string;
  /** Completed, structurally valid final reviews, including rejections. */
  passes: number;
};

const text = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !v.includes("\0");
const strings = (v: unknown): v is string[] => Array.isArray(v) && Array.from(v).every(text);

function validShot(s: WriterShot) {
  if (!s || ![s.title, s.location, s.action, s.camera, s.start, s.end, s.sourceQuote].every(text) ||
      ![s.speaker, s.line, s.focus, s.holderIn, s.holderOut, s.reveal, s.withhold].every(x => x === "" || text(x)) ||
      !strings(s.cast) || !strings(s.props) || !["wide", "medium", "close", "insert"].includes(s.framing) ||
      !Number.isInteger(s.seconds) || s.seconds < 3 || s.seconds > 8) return false;
  const names = [...s.cast, ...s.props];
  try { checkCues(s); } catch { return false; }
  return new Set(names).size === names.length &&
    (!s.focus || names.includes(s.focus) || s.focus === s.location) &&
    (!!s.line === !!s.speaker) && (!s.speaker || s.cast.includes(s.speaker)) &&
    [s.holderIn, s.holderOut].every(who => !who || (s.props.length && (who === "桌面" || s.cast.includes(who))));
}

// Only compare what the crew would film. Order matters for blocking and the
// primary prop, but not for the look catalogue. Older drafts may lack art.
function shootingKey(draft: WriterDraft): string | null {
  if ("pass" in draft || "blockers" in draft || !Array.isArray(draft.shots) ||
      !draft.shots.length || draft.shots.length > 48 || !Array.from(draft.shots).every(validShot)) return null;
  const art = draft.art === undefined ? [] : draft.art;
  if (!Array.isArray(art) || !Array.from(art).every(a => a && text(a.name) && text(a.look)) ||
      new Set(art.map(a => a.name)).size !== art.length) return null;
  return canonicalJson({
    shots: draft.shots.map(s => ({
      location: s.location, cast: s.cast, props: s.props, speaker: s.speaker, line: s.line, action: s.action,
      seconds: s.seconds, framing: s.framing, camera: s.camera, focus: s.focus,
      start: s.start, end: s.end, holderIn: s.holderIn, holderOut: s.holderOut, reveal: s.reveal, withhold: s.withhold,
      ...(s.timing && { timing:s.timing }), ...(s.propCues && { propCues:s.propCues }),
    })),
    art: art.map(a => [a.name, a.look] as const).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  });
}

function issueKey(value: string) {
  return value.normalize("NFKC").replace(/\s+/gu, "").replace(/[。.!?]+$/u, "");
}

function question(issue: string) {
  const words = Array.from(issue.replace(/\s+/gu, " ").trim());
  return "请判断「" + words.slice(0, 72).join("") + (words.length > 72 ? "…" : "") + "」应保留原意还是调整拍法？";
}

/** Input is activeEntries(work). No mutation, network calls or approval.
 * writerContext and the decoder remain authoritative for source and staging. */
export function directorRunState(entries: readonly WriterEntry[]): DirectorRunState {
  let passes = 0;
  const stop = (reason: string): DirectorRunState => ({ state: "blocked", passes, reason: "已保留原稿。" + reason });
  const broken = () => stop("轮次或上下稿衔接异常，请确认要从哪份完整稿继续？");
  const malformed = () => stop("稿件或终审结论不完整，请先核对这次回执，哪些内容需要更正？");
  if (!Array.isArray(entries as unknown)) return malformed();
  if (!entries.length) return { state: "run", next: 1, passes, reason: "从原文分析人物和因果，写第一稿。" };

  const first = entries[0]!;
  let expected: WriterRound = 1;
  let parent: string | null = null;
  let key = "";
  const requests = new Set<string>();
  const failures: { key: string; issues: string[] }[] = [];
  for (const entry of entries) {
    if (!entry || ![entry.requestId, entry.responseId, entry.model, entry.bodyDigest, entry.sourceId,
      entry.episodeId, entry.projectBasis, entry.brief].every(text) || !Number.isFinite(entry.createdAt) ||
      !Number.isInteger(entry.targetSeconds) || entry.targetSeconds < 6 || entry.targetSeconds > 90 ||
      !entry.result || typeof entry.result !== "object") return malformed();
    if (entry.parentId !== parent || requests.has(entry.requestId) || entry.result.round !== expected ||
        entry.sourceId !== first.sourceId || entry.episodeId !== first.episodeId ||
        entry.projectBasis !== first.projectBasis || entry.brief !== first.brief ||
        entry.targetSeconds !== first.targetSeconds) return broken();
    const r: WriterEntry["result"] = entry.result;
    if ("invalid" in r) return stop("上一轮未能校验，先核对原单。是否需要人工校正原文短引或稿件内容？");
    if (!strings(r.analysis) || !r.analysis.length) return malformed();
    requests.add(entry.requestId);
    parent = entry.requestId;
    if (r.round !== 3) {
      const draft = shootingKey(r);
      if (!draft) return malformed();
      if (r.round === 2) key = draft;
      expected = r.round === 1 ? 2 : 3;
      continue;
    }
    if ("shots" in r || "art" in r || !strings(r.blockers) || r.blockers.some(v => !issueKey(v)) ||
        r.pass !== (r.blockers.length === 0)) return malformed();
    passes++;
    if (r.pass) {
      if (requests.size !== entries.length) return broken();
      return { state: "ready", passes, reason: "终审通过，请核对调度后决定是否采用。" };
    }
    failures.push({ key, issues: r.blockers });
    expected = 2;
  }

  const last = failures.at(-1);
  if (last) {
    if (passes >= 3) return stop("已完成三次终审，仍有分歧。" + question(last.issues[0]!));
    const older = failures.slice(0, -1);
    const repeated = last.issues.find(issue => older.some(f =>
      f.key === last.key && f.issues.some(previous => issueKey(previous) === issueKey(issue))));
    if (repeated) return stop("拍摄稿未变，终审再次指出同一问题。" + question(repeated));
    if (expected === 3 && key !== last.key && older.some(f => f.key === key))
      return stop("改稿又回到此前被退回的拍法，已暂停循环。" + question(last.issues[0]!));
  }
  return {
    state: "run", next: expected, passes,
    reason: expected === 3 ? "第二稿已完成，按原文和调度独立终审。"
      : last ? "保留第一稿，按终审意见重新改写第二稿。" : "结合第一稿和排练结果，完成导演改稿。",
  };
}
