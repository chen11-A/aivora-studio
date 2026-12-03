import {
  buildAudioMouthContract,
  buildPositiveAntiDriftLine,
  resolveAntiDriftTrack,
} from "../../shared/prompt-compiler";
import type { ProjectWorkspace, Shot, VideoGenMode } from "../../shared/types/domain";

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
 * Builds an explicit video-generation continuity/cinematography suffix appended to the
 * locked prompt according to the shot's active mode (`first_frame` / `first_last` / `multimodal_ref`),
 * reference video attachment, native audio/mouth contract, and dual-track anti-drift policy.
 */
export function buildVideoDirectionSuffix(input: {
  workspace: ProjectWorkspace;
  shot: Shot;
  mode: VideoGenMode;
  hasLastFrame: boolean;
  hasReferenceVideo: boolean;
  nativeAudioEnabled: boolean;
  protocol?: string;
  existingConstraints?: ReadonlyArray<string>;
}): string {
  const lines: string[] = [];

  if (input.mode === "first_last" && input.hasLastFrame) {
    lines.push(
      "首尾帧自然物理演进：严格从首帧姿态、光线与构图平稳过渡到尾帧目标状态，中间动作遵循惯性与物理因果，严禁画面突变或跳帧。",
    );
  } else if (input.mode === "multimodal_ref") {
    lines.push(
      "多参考资产一致性：严格锁定所有输入参考图中的角色面部五官、服装细节与场景空间布局，不漂移、不换脸。",
    );
  }

  if (input.hasReferenceVideo) {
    lines.push(
      "参考视频运镜与节奏：复刻参考视频的镜头运动轨迹、推进节奏与物理动态质感，主体与场景严格使用已锁定参考图。",
    );
  }

  if (resolveAntiDriftTrack(input.protocol) === "positive_only") {
    const positiveGuard = buildPositiveAntiDriftLine(
      input.workspace,
      input.shot,
      input.existingConstraints ?? [],
    );
    if (positiveGuard) {
      lines.push(`镜头守恒：${positiveGuard}。`);
    }
  }

  lines.push(buildAudioMouthContract(input.workspace, input.shot, input.nativeAudioEnabled));

  return lines.length > 0 ? `\n[镜头导演与音画指令] ${lines.join(" ")}` : "";
}
