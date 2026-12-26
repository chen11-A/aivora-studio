import { suppressFaceDirection } from "./prompt-compiler-focus";

/**
 * Prompt Inversion Distillation & CLEAN_GRID storyboard prompt builder:
 * - Upstream first-frame image prompts carry rich static visual DNA (appearance, wardrobe, lighting).
 * - Downstream I2V video prompts MUST strip static appearance bloat so models focus strictly
 *   on physical motion endpoint, camera move, and timing ("提示词反转铁律").
 */

const STATIC_APPEARANCE_CLAUSES =
  /(?:发髻|长发|短发|眼眸|眉目|鼻梁|五官|瓜子脸|鹅蛋脸|剑眉|星目|衣襟|服饰|长袍|战袍|裙摆刺绣|发簪|耳环|身高|身材|皮肤白皙|质感细腻|电影级调色|8k|4k|超高清|masterpiece|best quality|photorealistic|highly detailed)[^，。；,.!?！？]*/gi;

export function distillMotionOnlyVideoPrompt(params: {
  visualPrompt: string;
  cameraMove?: string;
  durationSec?: number;
  hasLockedFirstFrame: boolean;
}): string {
  const raw = params.visualPrompt.trim();
  if (!raw) return "";
  if (!params.hasLockedFirstFrame) return raw;

  const stripped = raw
    .replace(STATIC_APPEARANCE_CLAUSES, "")
    .replace(/[，,；;]{2,}/g, "，")
    .replace(/^[，,；;、\s]+|[，,；;、\s]+$/g, "")
    .trim();

  const motionCore = stripped.length >= 6 ? stripped : raw;
  const cam = params.cameraMove && params.cameraMove !== "固定" ? `镜头${params.cameraMove}` : "固定机位";
  const dur = params.durationSec ? `时长 ${params.durationSec}s` : "";
  return [
    motionCore,
    `${cam}${dur ? `，${dur}` : ""}`,
    suppressFaceDirection(raw)
      ? "延续首帧可见主体的位置、遮挡关系与光影，只执行指定动作与运镜。"
      : "保持首帧角色五官、服饰与场景光影完全一致，仅执行上述动作与运镜。",
  ]
    .filter(Boolean)
    .join("；");
}

/**
 * Mode-specific prompt builder for `first_last` bridging (v3.2 P0-2):
 * Focuses strictly on the continuous physical transition path from the locked start frame to the
 * locked end frame, explicitly discouraging morphing / crossfade shortcuts.
 */
export function compileFirstLastBridgePrompt(params: {
  visualPrompt: string;
  openingState?: string;
  endingState?: string;
  cameraMove?: string;
  durationSec?: number;
}): string {
  const raw = params.visualPrompt.trim();
  const stripped = raw
    .replace(STATIC_APPEARANCE_CLAUSES, "")
    .replace(/[，,；;]{2,}/g, "，")
    .replace(/^[，,；;、\s]+|[，,；;、\s]+$/g, "")
    .trim();
  const motionCore = stripped.length >= 6 ? stripped : raw;
  const cam = params.cameraMove && params.cameraMove !== "固定" ? `镜头${params.cameraMove}` : "固定机位";
  const dur = params.durationSec ? `在 ${params.durationSec}s 内` : "";
  const stateLine =
    params.openingState?.trim() && params.endingState?.trim()
      ? `从「${params.openingState.trim()}」自然连续过渡到「${params.endingState.trim()}」`
      : "";
  return [
    `[首尾帧物理桥接] ${cam}${dur ? `，${dur}` : ""}完成连续物理运动：${motionCore}`,
    stateLine,
    "首尾帧之间必须通过真实肢体位移与物体因果运动衔接，保持背景透视与光影连续，禁止画面交叉淡化、叠化或瞬间跳切。",
  ]
    .filter(Boolean)
    .join("；");
}

export function buildCleanGridStoryboardPrompt(params: {
  layout: "2x2" | "3x3";
  sceneTitle: string;
  sceneDesc: string;
  shotBeats: string[];
  stylePreset?: string;
  aspectRatio: "16:9" | "9:16";
}): string {
  const count = params.layout === "3x3" ? 9 : 4;
  const gridLabel = params.layout === "3x3" ? "3×3 九宫格" : "2×2 四宫格";
  const beats = params.shotBeats.slice(0, count);
  while (beats.length < count) {
    beats.push(`延续「${params.sceneTitle}」的同场氛围细节过渡镜头`);
  }
  const panelLines = beats.map((b, i) => `格${i + 1}：${b.trim()}`).join("；");
  return [
    `单张 ${params.aspectRatio} ${gridLabel} 连续分镜板（严格等分 ${count} 格，细黑分割线，严禁第 ${count + 1} 格，画面绝对零文字/零编号/零对话框/零水印）。`,
    `所有格子共享同一场景「${params.sceneTitle}」${params.sceneDesc ? `（${params.sceneDesc}）` : ""}、统一色温光影与角色服饰。`,
    params.stylePreset ? `画风介质：${params.stylePreset}。` : "",
    panelLines,
    "景别需在远景建立、中景互动、过肩反打与特写之间交替，禁止连续 3 格同景别。",
  ]
    .filter(Boolean)
    .join("\n");
}
