import { z } from "zod";
import { frameAtOrAfter, tailWindow, missingReading, readingInterval } from "./reading-plan";
import type { Shot } from "./types/domain";

export const TailEditSchema = z.discriminatedUnion("mode", [
  z.object({mode:z.literal("native"), startFrame:z.number().int().min(0).max(95)}).strict(),
  z.object({mode:z.literal("fit")}).strict(),
]);
export type TailEdit = z.infer<typeof TailEditSchema>;
export const TailSelectionSchema = z.object({
  side:z.enum(["left","right"]).optional(),
  flowSec:z.union([z.literal(3),z.literal(4)]),
  takeId:z.string().min(1).max(256),
  sourceSha:z.string().regex(/^[a-f0-9]{64}$/),
  edit:TailEditSchema,
  calibrationSha:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  reviewId:z.string().uuid().optional(),
}).strict();
export type TailSelection = z.infer<typeof TailSelectionSchema>;

export function editProblem(shot: Shot, flowSec: number, edit: TailEdit) {
  const t = tailWindow(shot);
  if (!t || Math.abs(t.total - shot.durationSec * 24) > 1e-6) return "末两拍需完整、连续的 24 帧时间轴。";
  const issue = missingReading(shot);
  if (issue) return issue;
  if (t.missing) return "末段原速阅读还差 " + t.missing + " 帧，请先核对保护范围和文字要求。";
  if (t.target && readingInterval(shot, t.total, t.target, "0".repeat(t.locked) + "1".repeat(t.available)).missing)
    return "裁切或变速后末段无法容纳完整阅读时间，请先调整。";
  if (t.available > flowSec * 24) return "回片长度不足，请重新选择生成时长。";
  if (!TailEditSchema.safeParse(edit).success ||
    (edit.mode === "native" && edit.startFrame + t.available > flowSec * 24)) return "原速取窗超出预计回片范围，请重新选择起点。";
  return null;
}

export function describeTailEdit(edit: TailEdit, flowSec: number, lockUntilSec: number, durationSec: number, holdFromSec: number) {
  const locked = frameAtOrAfter(lockUntilSec);
  const count = Math.round(durationSec * 24) - locked;
  const hold = Math.round(durationSec * 24) - frameAtOrAfter(holdFromSec);
  const opening = "保留原片至第 " + (locked - 1) + " 帧（从零计），核对接点夹持。";
  if (edit.mode === "fit") return opening + "整段 " + flowSec + " 秒映射为 " + count + " 帧，平均约 " +
    (flowSec * 24 / count).toFixed(2) + " 倍速。保留首尾图，首帧可能重复，中间可能跳帧。预计停留 " + hold + " 帧。";
  const end = edit.startFrame + count;
  const skipTail = flowSec * 24 - end;
  return opening + "原速取回片第 " + edit.startFrame + "–" + (end - 1) + " 帧。" +
    (edit.startFrame === 0 ? "首帧可能重复。" : "跳过前 " + edit.startFrame + " 帧，核对是否跳过夹紧或产生跳切。") +
    (skipTail ? "舍去末 " + skipTail + " 帧，目标尾图可能不入剪。" : "保留尾图所在帧。") +
    "计划停留 " + hold + " 帧，需核对动作是否及时完成。";
}
