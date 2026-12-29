import type { UpdateShotInput } from "@shared/types/domain";

export function inferShotPatchLabel(patch: Omit<UpdateShotInput, "projectId">): string {
  if ("locked" in patch) return patch.locked ? "锁定镜头" : "解锁镜头";
  if ("trimInSec" in patch || "trimOutSec" in patch) return "裁切入出点";
  if ("playbackRate" in patch) return "调整镜头变速";
  if ("freezeTailSec" in patch) return "调整末帧定格";
  if ("frameCadence" in patch) return "修改定格帧率";
  if ("impactFx" in patch) return "修改冲击特效";
  if ("colorGradePreset" in patch) return "修改单镜调色";
  if ("reframe" in patch) return "调整焦距构图";
  if ("seamTransitionType" in patch || "seamTransitionSec" in patch) return "修改转场";
  if ("audioJcutSec" in patch) return "调整音画错峰";
  if ("seamSfxType" in patch || "seamSfxVolumeDb" in patch) return "修改接缝音效";
  if ("actionSfxCues" in patch) return "修改镜内动作音效";
  if ("overlayCard" in patch) return "修改 2D 漫剧包装";
  if ("subtitle" in patch) return "修改字幕";
  if ("dialogue" in patch) return "修改对白";
  if ("durationSec" in patch) return "修改镜头时长";
  return "编辑镜头";
}
