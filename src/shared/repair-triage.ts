import { reviewContext } from "./candidate-review-context";
import type { Shot, Take } from "./types/domain";
import type { CandidateVerdict } from "./types/candidate-video-review";

const rules = [
  ["遮挡", /遮挡|遮罩|穿帮|穿模|压页|挡住|露字|前后层/, "只校正接触区的遮罩和层序，逐帧核对显露边缘。"],
  ["口型", /口型|口形|嘴型|嘴形|嘴唇|唇形|唇音|音画不同步|声画不同步/, "沿用原声，仅对发声句的嘴部做同步校正。"],
  ["接缝", /接缝|连戏|接不上|跳切|跳轴|首尾|断帧|前后镜|衔接/, "连看前后镜，只修切点两侧的异常帧，保留已锁前段。"],
  ["剪辑", /剪辑|时长|节奏|剪点|裁切|停留|读不完|太快|太慢|转场/, "先试镜内取帧和节奏微调，保持总长与邻镜剪点。"],
  ["动作", /动作|走位|姿势|表演|抽信|抽取|抬手|伸手|反向|方向|手势|僵硬|漏拍/, "仅调整失败节拍的动作和起止姿态，先做本地预演。"],
  ["画面", /画面|色差|色彩|曝光|亮度|闪烁|变脸|换脸|换装|漂移|模糊|变形|畸形|构图|服装|文字|错字/, "先局部调色、修字或修补出错区域，保留其余像素。"],
] as const;

export function repairAdvice(note: string) {
  const clues = note.split(/[。！？；，,;\n]/).filter(item =>
    !/未发现|未见|没有|无需|无异常|已通过|已达标|表现正常/.test(item)).join(" ");
  return rules.filter(([, pattern]) => pattern.test(clues))
    .map(([kind, , advice]) => ({ kind, advice }));
}

// Route only from the author's observations. Never use a target pose or a
// screening result as proof of a completed performance.
export function repairOrder({ note, attempts = [], observations = [] }:
  Pick<CandidateVerdict, "note" | "attempts" | "observations">) {
  const issue = observations.find(o => o.finding === "未知" && ["动作","空间","视觉"].includes(o.dimension));
  if (issue) return "先复看源片 " + issue.at + " 秒的" + issue.dimension +
    "。证据不足，先标明可见范围和遮挡，暂缓改画或补拍。";
  const failed = observations.filter(o => o.finding === "偏差");
  const clues = [note, ...failed.map(o => o.detail)].join("。");
  const ink = /错字|字形|乱码|笔迹|信面|落款|露字|手写字|文字错误|文字不对|字写错/.test(clues);
  const movement = failed.some(o => o.dimension === "动作" || o.dimension === "空间");
  const contact = /手指|指腹|压页|遮挡|遮罩|穿帮|穿模|袖口|阴影|反射/.test(clues);
  const motionGap = movement || /没有抽出|只提角|只掀|未夹|没夹|未抽|滑落后未恢复|错手|反向移动/.test(clues);
  const hasEnd = attempts.some(a => a.outcome === "完成");
  const incomplete = attempts.filter(a => a.outcome !== "完成");
  if (motionGap || (!hasEnd && incomplete.length)) {
    return "先核对失败的那一次接触与结果，修字无法补足缺失动作。先找同镜已许可的完整表演做原速试排，仍缺画面才预演最小补拍范围。";
  }
  if (ink && hasEnd) {
    const again = incomplete.some(a => !attempts.some(b => b.outcome === "完成" &&
      b.action.trim() === a.action.trim() && b.start >= a.end));
    if (again) return "另有未完成或未知的动作，请逐次核对后再决定是否只改字。";
    return "先保留已完成动作和原声，核实是否只需修字。空回贴对齐后，" +
      (contact ? "逐帧圈出手、压页、反射或阴影涉及的范围，无法分离时暂停叠字。" :
        "检查前景遮挡与连续可读时间，仅调整文字层。");
  }
  if (ink) return "先复看文字出现前后的动作和遮挡，动作成立再做空回贴对照。不凭文字问题重拍整镜。";
  if (attempts.some(a => a.outcome === "完成" && a.pauseFrom != null && a.pauseChoice === "待比较"))
    return "保留已完成的动作，先比较保留犹豫和直接完成的原速同声方案。无可用窗口就说明冲突。";
  return undefined;
}

function currentReviews(projectId: string, shot: Shot, takes: readonly Take[]) {
  return takes.flatMap(take => {
    const r = take.candidateReview;
    const verdict = r?.verdict;
    if (take.kind !== "video" || take.shotId !== shot.id || !r || !verdict ||
        r.shotId !== shot.id || r.episodeId !== shot.episodeId || r.projectId !== projectId ||
        r.takeId !== take.id || !take.mediaSha256 || r.mediaSha256.toLowerCase() !== take.mediaSha256.toLowerCase() ||
        r.blocked !== verdict.marks.includes("fail")) return [];
    const { stamp, beats } = reviewContext({ projectId, shot, take });
    if (verdict.stamp !== stamp || verdict.marks.length !== beats.length) return [];
    return [{ verdict, revision: r.revision, hash: r.mediaSha256.toLowerCase(), version: take.versionNumber }];
  }).sort((a, b) => b.revision - a.revision);
}

export function hasRepair(projectId: string, shot: Shot, takes: readonly Take[]) {
  // A revised technique resets repeat counting, but cannot certify failed footage
  // or silently unlock the soundtrack while replacing it.
  if (!shot.selectedVideoTakeId && !shot.selectedSpeechTakeId && !shot.preservedNativeAudio) return false;
  return takes.some(t => {
    const review = t.candidateReview;
    return t.kind === "video" && t.shotId === shot.id && review?.blocked &&
      review.projectId === projectId && review.episodeId === shot.episodeId &&
      review.shotId === shot.id && review.takeId === t.id &&
      review.mediaSha256.toLowerCase() === t.mediaSha256?.toLowerCase();
  });
}

// Compare only the last two distinct, human-reviewed sources for this shot.
// A local screening or a duplicate import must never create a failed attempt.
export function repeatedRepair(projectId: string, shot: Shot, takes: readonly Take[]): string | null {
  const reviews = currentReviews(projectId, shot, takes);
  const latest = reviews[0];
  if (!latest) return null;
  const previous = reviews.find(r => r.hash !== latest.hash);
  if (!previous) return null;
  const beat = latest.verdict.marks.findIndex((m, i) => m === "fail" && previous.verdict.marks[i] === "fail");
  if (beat < 0) return null;
  const note = (value: string) => value.replace(/[\s，。！？,.!?]/g, "");
  const now = repairAdvice(latest.verdict.note);
  const before = repairAdvice(previous.verdict.note);
  const same = now.find(r => before.some(p => p.kind === r.kind));
  const exact = note(latest.verdict.note);
  // A free-text note with several failures cannot assign categories to individual beats.
  const single = [latest, previous].every(r => r.verdict.marks.filter(m => m === "fail").length === 1);
  const match = single && same && now.length === 1 && before.length === 1 ? same.kind :
    exact && exact === note(previous.verdict.note) ? "相同审片意见" : null;
  if (!match) return null;
  return `v${previous.version} 与 v${latest.version} 第${beat + 1}拍连续两版需返修（${match}）。暂停整镜重发，请在 A/B 对比篮重新评估原因，复核逐拍结论或修订动作要求后重新批准。`;
}
