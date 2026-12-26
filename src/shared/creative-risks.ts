import type { Shot } from "./types/domain";

// Local editorial cues only. An accepted clip is not proof of another clip's quality.
export function sampleRisksForShot(shot: Shot, previous?: Shot): string[] {
  const risks: string[] = [];
  if (shot.keyBeat) risks.push("剧情转折");
  if (shot.characterAssetIds.length || shot.assetVariantMap && Object.keys(shot.assetVariantMap).length)
    risks.push("角色造型");
  if (shot.characterAssetIds.length > 1 || shot.performanceSheet) risks.push("表演");
  if (shot.spatialBlocking || shot.cameraMove !== "固定" || shot.referenceVideoPath) risks.push("空间走位");
  if (shot.continuityPlan || shot.endFrameMediaPath) risks.push("连戏");
  if (shot.propAssetIds?.length || /手指|递给|抽出|交接|握住|翻页/.test(shot.visualPrompt)) risks.push("手物接触");
  if (shot.dialogue.trim() || shot.dialogueTurns?.length || shot.audioJcutSec) risks.push("对白和声音");
  if (shot.visibleTextConstraint?.trim() || shot.overlayCard) risks.push("可见文字");
  if (previous && previous.videoPlanMode !== shot.videoPlanMode || shot.overlayCard || shot.reframe)
    risks.push("混合工艺");
  return risks;
}
