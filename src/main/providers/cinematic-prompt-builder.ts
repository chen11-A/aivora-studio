import { suppressFaceDirection } from "../../shared/prompt-compiler-focus";
import { compileConcreteContinuityDirectives } from "../../shared/continuity-validator";
import {
  buildAudioMouthContract,
  buildPositiveAntiDriftLine,
  resolveAntiDriftTrack,
} from "../../shared/prompt-compiler";
import { compileSpatialBlockingPromptLine } from "../../shared/spatial-auto-blocking";
import type { ContinuityRenderTarget } from "../../shared/continuity-directives";
import type { UpstreamAdoptedTakeSnapshot } from "../../shared/types/continuity";
import type { ProjectWorkspace, Shot, VideoGenMode } from "../../shared/types/domain";
import type { InjectedRefSummary } from "../../shared/types/jobs";

/**
 * Enhances scene asset portrait prompts with multi-angle spatial consistency guidance
 * (inspired by studio 5-grid / multi-view scene sheets) so walls, doors, windows, and
 * key light direction remain locked across reverse cuts.
 */
export function buildSceneSpatialAnchorPrompt(
  sceneName: string,
  description: string,
  lightingNotes?: string,
): string {
  const desc = description.trim() || `展现「${sceneName}」的空间建筑与光影氛围`;
  const lighting = lightingNotes?.trim();
  return [
    `影视场景空间设定图（空镜无杂乱路人）：${sceneName}。`,
    `${desc}。`,
    lighting ? `场次光影与光学基调：${lighting}。` : "",
    "明确呈现主空间建筑结构、门窗方位、地面材质与主光源方向，保持前后景透视统一，方便多机位反打连戏。",
  ]
    .filter(Boolean)
    .join("");
}

/**
 * Compiles structured continuity state assembled by `plan-builder.ts` (opening state,
 * concrete zone + exclusions, light states, prop holders, allowed changes, ending state,
 * locked refs, and adopted upstream take provenance) into explicit video/image instructions.
 */
export function compileShotContinuityDirectivesSection(input: {
  workspace: ProjectWorkspace;
  shot: Shot;
  prevShot?: Shot | null;
  target?: ContinuityRenderTarget;
  upstreamAdoptedTake?: UpstreamAdoptedTakeSnapshot | null;
  lockedRefs?: ReadonlyArray<InjectedRefSummary>;
}): { directives: string[]; block: string; spatialLine?: string; cameraOnly?: boolean } {
  const directives = compileConcreteContinuityDirectives(
    input.workspace,
    input.shot,
    input.prevShot ?? null,
    input.target ?? "video",
  );
  const spatialLine = compileSpatialBlockingPromptLine(input.shot.spatialBlocking, input.shot.visualPrompt, input.shot.characterAssetIds);
  const promptParts = spatialLine ? [...directives, spatialLine] : [...directives];
  const up = input.upstreamAdoptedTake;
  if (input.target !== "end_frame" && up && up.usedTailAnchor && up.takeId) {
    promptParts.push(
      `承接上一镜已采用版本：「${up.shotTitle}」v${up.takeVersion ?? 1}（采用区间 ${up.trimInSec.toFixed(2)}–${up.trimOutSec.toFixed(2)}s），严禁使用未采用的废版素材`,
    );
  }
  if (promptParts.length === 0) {
    return { directives: [], block: "" };
  }
  const refNote =
    input.lockedRefs && input.lockedRefs.length > 0
      ? `；已锁定参考：${input.lockedRefs.map((r) => `${r.name}`).join("、")}`
      : "";
  return {
    ...(spatialLine ? { spatialLine, cameraOnly: suppressFaceDirection(input.shot.visualPrompt) ||
      !input.shot.spatialBlocking?.actors.some(a => input.shot.characterAssetIds.includes(a.assetId)) } : {}),
    directives: spatialLine ? [...directives, spatialLine] : directives,
    block: `\n[本镜连戏编译] ${promptParts.join("；")}${refNote}。`,
  };
}

/**
 * Builds an explicit video-generation continuity/cinematography suffix appended to the
 * locked prompt according to the shot's active mode (`first_frame` / `first_last` / `multimodal_ref`),
 * reference video attachment, native audio/mouth contract, and dual-track anti-drift policy.
 */
export function buildVideoDirectionSuffix(input: {
  workspace: ProjectWorkspace;
  shot: Shot;
  mode: VideoGenMode;
  compositionTrial?: boolean;
  hasLastFrame: boolean;
  hasReferenceVideo: boolean;
  sentImageCount: number;
  nativeAudioEnabled: boolean;
  suppressLipSync?: boolean;
  protocol?: string;
  existingConstraints?: ReadonlyArray<string>;
}): string {
  const lines: string[] = [];

  if (input.compositionTrial) {
    lines.push("仅核对构图、遮挡与走位，不将代理人外观作为角色依据。");
  } else if (input.mode === "first_last" && input.hasLastFrame) {
    lines.push(
      "首尾帧自然物理演进：严格从首帧姿态、光线与构图平稳过渡到尾帧目标状态，中间动作遵循惯性与物理因果，严禁画面突变或跳帧。",
    );
  } else if (input.mode === "multimodal_ref" && input.sentImageCount > 1) {
    lines.push(
      suppressFaceDirection(input.shot.visualPrompt)
        ? "多参考资产一致性：保持已指定的可见主体、道具和场景空间关系。"
        : "多参考资产一致性：严格锁定所有输入参考图中的角色面部五官、服装细节与场景空间布局，不漂移、不换脸。",
    );
  }

  if (input.hasReferenceVideo && !input.compositionTrial) {
    lines.push(
      "参考视频运镜与节奏：复刻参考视频的镜头运动轨迹、推进节奏与物理动态质感。" +
        (input.sentImageCount ? "主体与场景使用已锁定参考图。" : ""),
    );
  }

  if (!input.compositionTrial && resolveAntiDriftTrack(input.protocol) === "positive_only") {
    const positiveGuard = buildPositiveAntiDriftLine(
      input.workspace,
      input.shot,
      input.existingConstraints ?? [],
    );
    if (positiveGuard) {
      lines.push(`镜头守恒：${positiveGuard}。`);
    }
  }

  lines.push(buildAudioMouthContract(input.workspace, input.shot, input.nativeAudioEnabled, input.suppressLipSync));

  return lines.length > 0 ? `\n[镜头导演与音画指令] ${lines.join(" ")}` : "";
}
