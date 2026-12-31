import { angles, type Rehearsal } from "./rehearsal";

// Only the structured cues travel. Internal notes and proxy images remain local.
export function rehearsalDirection(p: Rehearsal, offset = 0): string {
  const sec = (n: number) => Number(Math.max(0, n - offset).toFixed(4)) + "秒";
  const view = "单一连续镜头，" + angles[p.camera] + "，不切镜。" +
    (p.executor === "post" ? "运镜留给剪辑，保持机位。" : "");
  const hand = p.hand === "right" ? "右手" : "左手";
  const edge = p.edge === "left" ? "左" : "右";
  const grip = p.gripEnd ? (p.gripEnd === "top" ? "上" : "下") : "";
  const detail = hand + "在书本自身" + edge + "页外沿" + grip + "侧";
  const time = sec(p.startSec) + "至" + sec(p.stopSec);
  const inProgress = offset >= p.startSec;
  if (p.action === "still") return view + "保留当前动作结果与持物关系。";
  if (offset >= p.stopSec) return view + "从已完成状态保持至片尾，不重演前面的动作。";
  const lead = inProgress ? "从当前进度接着做，不复位。" : "";
  switch (p.action) {
    case "door": {
      const start = inProgress ? "当前状态" : p.angleIn + "度、跨槛进度" + p.crossingIn + "%";
      const ring = p.ring === "hit" ? "铃只受击一次。" : p.ring === "tail" ? "铃仅延续余摆，不再撞击。" : "";
      return view + lead + time + "，同一扇门，门框自身" + (p.hinge === "left" ? "左" : "右") +
        "铰链，开度从" + start + "连续变化至" + p.angleOut + "度、跨槛进度" + p.crossingOut + "%。" + ring;
    }
    case "turn": return view + lead + time + "，" + hand + "翻过一页，仅露出纸角，书脊稳定。";
    case "touch": return view + lead + time + "，" + detail + "靠近纸角，" +
      (p.contactMode === "leave-gap" ? "停在旁边，指纸之间留缝。" : "到位时指腹刚贴纸角。") + "纸不移动。";
    case "pull": {
      const prep = inProgress ? "保持同一夹点。" :
        (p.contactMode === "first-touch" && p.touchSec !== undefined && offset < p.touchSec
          ? "由留缝靠近，到" + sec(p.touchSec) + "首次贴住纸角。" : "指腹已贴住纸角。") +
        "拇指托入夹紧，在" + sec(p.startSec) + "前纸不移动。";
      const amount = Math.abs(p.distanceCm - 4.6) < .01 ? "约半张" : "约" + Math.round((1.4 + p.distanceCm) / 12 * 100) + "%";
      return view + lead + detail + "。" + prep + time + "，沿书面向书本自身" + edge +
        "侧连续平抽一次，手纸同步，书脊和压页边固定，不上掀。到位露出" + amount +
        (p.distanceCm < 10.6 ? "，其余仍在同一页下" : "") + "，夹住停稳至片尾。";
    }
    case "release": return view + lead + detail + "沿用同一夹点，" + time + "松手，纸留在同一压页下，不再抽动。";
    case "ticket": return view + lead + time +
      (offset >= p.startSec + (p.stopSec-p.startSec)*.6 ? "，接着转正票据。" : "，滑票一次再转正一次。") +
      "保持并置，指尖离开可读区域。";
  }
}
