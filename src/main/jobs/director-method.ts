import { compileContactAction } from "../../shared/contact-action";
import { sampleInputs } from "../../shared/director-sample";
import { evaluateShotVisualStatus, resolveActiveVisualTake, resolveShotTrimWindow } from "../../shared/media-selection";
import { missingReading, quotedReading, readingInterval, readingTarget, tailWindow } from "../../shared/reading-plan";
import { isSyntheticMetadataOnlyPerformanceSheet } from "../../shared/shot-seam-helpers";
import type { ProjectWorkspace, Shot, VideoPlanMode } from "../../shared/types/domain";
import type { BatchGenerationMode } from "../../shared/types/jobs";

export type DirectorMethod = {
  path: "locked" | "reuse" | "local" | "review" | "generate" | "import";
  target?: VideoPlanMode;
  shotUpdatedAt: string;
  triggers: string[];
  conflicts: string[];
  uncovered: string[];
  spatial: string;
  method: string;
  alternative: string;
  order: boolean;
};

export function chooseMethod(ws: ProjectWorkspace, shot: Shot, mode: BatchGenerationMode, restricted: boolean,
  upgrade: boolean, speechSec: number | null, hasPlan: boolean): DirectorMethod {
  const evidence = sampleInputs(ws, shot);
  const visual = resolveActiveVisualTake(shot, ws.takes);
  const movie = evidence.ready && visual?.kind === "video";
  const stale = visual && evaluateShotVisualStatus(shot, ws.takes, ws.assets).state === "stale";
  const contact = compileContactAction(shot);
  const paper = contact.relevant && (contact.steps.some(step => step.kind !== "hold") ||
    /抽出|抽信|翻页|夹住|捏住|触纸/.test(shot.visualPrompt));
  const spatial = paper ? "局部 3D · 先核接触、夹持、位移和遮挡，手方向与纸张抽向分开" :
    shot.spatialBlocking || shot.referenceVideoPath || shot.characterAssetIds.length > 1 && shot.cameraMove !== "固定"
      ? "空间沙盘 · 对齐机位、人物视线和进出方向" : "沿用当前机位，无需新增 3D";
  const triggered = !!shot.performanceSheet && !isSyntheticMetadataOnlyPerformanceSheet(shot.performanceSheet);
  const continuity = !!(shot.endFrameMediaPath || shot.seamState?.upstreamSeam || shot.performanceSheet?.upstreamSeam);
  const native = shot.audioMode === "native_dialogue" && !!(shot.dialogue.trim() || shot.dialogueTurns?.length);
  const film = /电影|写实|实拍/.test(ws.project.stylePreset);
  const acting = triggered || shot.keyBeat && film || shot.characterAssetIds.length > 1 && !!shot.dialogue.trim();
  const motion = paper || acting || continuity || evidence.lipsRequired || native || !!shot.referenceVideoPath;
  const triggers = [paper && "纸面接触", acting && "表演节拍或剧情转折", continuity && "首尾连戏",
    evidence.lipsRequired && "说话人口型", native && "原生对白", shot.referenceVideoPath && "运动参照",
    shot.visibleTextConstraint && "可见文字", movie && "已有采用视频", evidence.candidate && "已有未采用候选",
    restricted && "可用预算受限"].filter((v): v is string => !!v);
  if (!triggers.length) triggers.push(film ? "静态交代镜，先核电影构图" : "无明确动态表演需求");
  const conflicts: string[] = [];
  const win = resolveShotTrimWindow(shot);
  if (speechSec !== null && speechSec > win.effectiveDurationSec)
    conflicts.push("配音超出裁后时长，先调整语速、裁窗或拆句，保留原词");
  if (evidence.lipIssue) conflicts.push(evidence.lipIssue);
  if (evidence.voiceGap) conflicts.push(native ? "先核原片音轨，不能自动切换为配音" : "缺有效对白，先定声线和时长");
  if (stale) conflicts.push("采用素材与当前设定可能不一致，先比对原片");
  if (paper) conflicts.push(...contact.gaps.slice(0, 2));
  const text = quotedReading(shot);
  const unclear = missingReading(shot);
  if (unclear) conflicts.push(unclear);
  if (text && readingInterval(shot, Math.round(shot.durationSec * 24), readingTarget(text)).missing)
    conflicts.push("裁后读字时间不足，请调整镜内节拍或拆独立特写");
  else if (tailWindow(shot)?.missing) conflicts.push("末段显字时间不足，若局部返修需先确认保护范围");
  const result = (path: DirectorMethod["path"], method: string, alternative: string, target?: VideoPlanMode): DirectorMethod => ({
    path, method, alternative, target, triggers, conflicts, uncovered: [], spatial, shotUpdatedAt: shot.updatedAt,
    order: !unclear && !restricted && hasPlan && !shot.locked && (mode === "speech" ? evidence.voiceGap :
      mode === "image" ? !evidence.ready && !evidence.candidate && shot.videoPlanMode !== "skip" :
      path === "generate" && shot.videoPlanMode === "paid_video" && (!movie || upgrade)),
  });
  if (shot.locked) return result("locked", "保留锁定方案", "先核现有素材，改选需解锁");
  if (shot.videoPlanMode === "skip") return result("local", "遵守跳过视频设置", "若需表演，回本镜明确改选");
  if (evidence.candidate) return result("review", "先审已有候选，不新增画面", "确需返修再指定本镜");
  if (movie && !(upgrade && hasPlan)) return result(stale || !!evidence.lipIssue ? "review" : "reuse",
    "复用实片，先看接缝与原声", paper ? "局部对照失败时仅返修动作段" : "确需重做另存候选");
  if (restricted) return result("import", evidence.ready ? "保留已有素材，仅本机预演" : "图卡排节奏，先导入授权素材",
    "预算调整后重新核对报价和样片，未切换渠道");
  if (stale && evidence.ready) return result("review", "先核原画和新设定", "已采用素材保留，核对后另做候选");
  if (motion || movie && upgrade) {
    if (shot.videoPlanMode !== "paid_video")
      conflicts.push("当前静帧不能验证该动作，可先本机预演，再明确选择视频或导入");
    return result("generate", movie ? "复核样片后升档，原版保留" : paper ? "局部 3D 预演后做动作样片" :
      native ? "原生音画样片，核实台词长度" : "动态表演样片，先排声画",
      "可导入授权视频或单镜交接，网页积分另核", "paid_video");
  }
  return result("local", evidence.ready ? "复用静帧，本机运镜" : "先导入或补首帧，再本机运镜",
    "需要真实表演时再选择视频", "still_motion");
}
