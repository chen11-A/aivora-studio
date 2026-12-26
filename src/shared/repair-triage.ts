import { reviewContext } from "./candidate-review-context";
import type { Shot, Take } from "./types/domain";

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
