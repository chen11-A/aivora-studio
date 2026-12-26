import { createHash } from "node:crypto";
import { createReadStream, lstatSync } from "node:fs";
import {
  isAudioMediaPath, isImageMediaPath, isSvgPlaceholderPath, isVideoMediaPath,
  resolveActivePreservedNativeAudio, resolveActiveVisualTake, resolveEffectiveSpeechTake,
} from "../../shared/media-selection";
import {
  previewTimelineSnapshotKey, rehearsalScope, type PreviewTimelineRequest, type PreviewTimelineResult,
} from "../../shared/preview-timeline";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { projectFileIdentity } from "../storage/project-file-identity";
import { resolveConfinedMediaPath } from "./media-protocol";
import { getEpisodePreviewTimeline } from "./preview-timeline";

class RehearsalMismatch extends Error {}
const changed = "本剧副本、选版、声音或裁点已变，请重新打开工程并确认试排。";

function fileStamp(dir: string, relative: string, label: string) {
  const path = !/[:?#]/u.test(relative) && resolveConfinedMediaPath(dir, relative);
  if (!path) throw new RehearsalMismatch(label + "文件缺失或不在本剧素材目录内，试排已停止。");
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.size <= 0n) throw new RehearsalMismatch(label + "不是有效的素材文件。");
  return { path, stamp: [path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("|") };
}

function selectedFile(dir: string, source: { mediaPath: string; mediaSha256: string | null }, label: string) {
  const expected = source.mediaSha256?.toLowerCase();
  if (!expected || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new RehearsalMismatch(label + "没有已确认的文件摘要，请重新导入并确认来源。");
  }
  const relative = source.mediaPath;
  return { ...fileStamp(dir, relative, label), relative, expected, label };
}

function selection(ws: ProjectWorkspace, input: PreviewTimelineRequest) {
  const { rehearsal, episodeId, projectId } = input;
  if (!rehearsal || ws.readOnlyReason || ws.archiveRescue || ws.project.id !== projectId ||
      !ws.episodes.some(e => e.id === episodeId && e.projectId === projectId) ||
      rehearsal.scope !== rehearsalScope(ws, episodeId, rehearsal.shotId)) {
    throw new RehearsalMismatch(changed);
  }
  const shot = ws.shots.find(s => s.id === rehearsal.shotId && s.episodeId === episodeId);
  if (!shot) throw new RehearsalMismatch(changed);
  const visual = resolveActiveVisualTake(shot, ws.takes);
  if (!visual || visual.id !== (shot.selectedVideoTakeId || shot.selectedImageTakeId) ||
      visual.candidateReview?.blocked || visual.candidateReview?.verdict?.marks.includes("fail") ||
      isSvgPlaceholderPath(visual.mediaPath) ||
      !(visual.kind === "video" ? isVideoMediaPath(visual.mediaPath) : isImageMediaPath(visual.mediaPath))) {
    throw new RehearsalMismatch("请先在本镜确认可用的画面，待选、需返修或占位素材不能试排。");
  }
  // The entire video, including any embedded sound, is one adopted file.
  const files = [selectedFile(ws.dirPath, visual, visual.kind === "video" ? "视频（含片内音轨）" : "静帧")];
  const { take: speech } = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets);
  if (speech) {
    if (speech.rejected || !isAudioMediaPath(speech.mediaPath)) throw new RehearsalMismatch("请重新确认本镜配音。");
    files.push(selectedFile(ws.dirPath, speech, "配音"));
  }
  const preserved = shot.audioMode === "tts_dub" ? null : resolveActivePreservedNativeAudio(shot, !!speech);
  if (preserved) {
    if (preserved.trimOutSec <= preserved.trimInSec ||
        !(isAudioMediaPath(preserved.mediaPath) || isVideoMediaPath(preserved.mediaPath))) {
      throw new RehearsalMismatch("请重新确认本镜保留原声的来源和裁点。");
    }
    files.push(selectedFile(ws.dirPath, preserved, "保留原声"));
  }
  return { files, visualId: visual.id, speechId: speech?.id ?? null };
}

// Only requested by the opt-in A/B viewer. Never accept renderer-provided file paths or checksums.
export async function verifiedRehearsalTimeline(
  input: PreviewTimelineRequest,
  openWorkspace: () => ProjectWorkspace,
  preview: typeof getEpisodePreviewTimeline = getEpisodePreviewTimeline,
): Promise<PreviewTimelineResult> {
  const { rehearsal, episodeId } = input;
  if (rehearsal?.confirmed !== true || !rehearsal.shotId || !rehearsal.scope) {
    return { ok: false, message: "尚未确认本镜素材的本机试排权限。" };
  }
  try {
    const workspace = openWorkspace();
    const identity = projectFileIdentity(workspace.dirPath);
    const { files, visualId, speechId } = selection(workspace, input);
    // Check the selected media before asking the timeline planner to probe it.
    for (const file of files) {
      if (fileStamp(workspace.dirPath, file.relative, file.label).stamp !== file.stamp) {
        throw new RehearsalMismatch(file.label + "文件在准备时发生变化，试排已停止。");
      }
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(file.path)) digest.update(chunk);
      if (digest.digest("hex") !== file.expected) {
        throw new RehearsalMismatch(file.label + "文件内容与已采用版本不符，请恢复原文件或重新确认来源。");
      }
    }
    const result = await preview({ workspace, episodeId });
    if (!result.ok) return result;
    const { timeline } = result;
    const window = timeline.windows.find(w => w.shotId === rehearsal.shotId);
    if (timeline.projectId !== input.projectId || timeline.episodeId !== episodeId ||
        timeline.snapshotKey !== previewTimelineSnapshotKey(workspace, episodeId) ||
        !window || window.visualTakeId !== visualId || window.speechTakeId !== speechId) {
      throw new RehearsalMismatch(changed);
    }
    // Reopen after ALL async reads. Another window may have edited a shot, or
    // changed the first file while the last file was still being read.
    const current = openWorkspace();
    if (identity !== projectFileIdentity(current.dirPath)) throw new RehearsalMismatch(changed);
    const latest = selection(current, input);
    if (latest.files.length !== files.length ||
        files.some((file, i) => file.stamp !== latest.files[i]?.stamp || file.expected !== latest.files[i]?.expected)) {
      throw new RehearsalMismatch("画面或声源文件在核对过程中改变，试排已停止。");
    }
    return { ok: true, timeline, verifiedRehearsalScope: rehearsal.scope };
  } catch (error) {
    return { ok: false, message: error instanceof RehearsalMismatch ? error.message :
      "无法核实作品、画面或声源文件，试排已停止。请检查本机文件后重读。" };
  }
}
