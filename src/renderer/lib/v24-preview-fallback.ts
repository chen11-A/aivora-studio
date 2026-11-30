import { resolveShotTrimWindow } from "@shared/media-selection";
import type { ProjectWorkspace } from "@shared/types/domain";
import type { V24DesktopApi } from "@shared/types/v24-cinematics";

export function createV24PreviewFallback(
  workspaces: Map<string, ProjectWorkspace>,
): V24DesktopApi {
  return {
    updateEpisodeColorGrade: async ({ projectId, episodeId, colorGradePreset }) => {
      const ws = workspaces.get(projectId);
      if (!ws) return { ok: false, message: "作品不存在" };
      ws.episodes = ws.episodes.map((e) =>
        e.id === episodeId ? { ...e, colorGradePreset } : e,
      );
      return { ok: true, workspace: structuredClone(ws), message: "已更新分集调色预览" };
    },
    reorderEpisodeShots: async ({ projectId, episodeId, orderedShotIds }) => {
      const ws = workspaces.get(projectId);
      if (!ws) return { ok: false, message: "作品不存在" };
      const orderMap = new Map(orderedShotIds.map((id, idx) => [id, idx]));
      ws.shots = ws.shots.map((s) =>
        s.episodeId === episodeId && orderMap.has(s.id)
          ? { ...s, orderIndex: orderMap.get(s.id)! }
          : s,
      );
      return { ok: true, workspace: structuredClone(ws), message: "已更新镜头顺序" };
    },
    splitShotAtTime: async ({ projectId, shotId, splitOffsetSec }) => {
      const ws = workspaces.get(projectId);
      if (!ws) return { ok: false, message: "作品不存在" };
      const orig = ws.shots.find((s) => s.id === shotId);
      if (!orig) return { ok: false, message: "镜头不存在" };
      const win = resolveShotTrimWindow(orig);
      const splitSourceDelta = Number((splitOffsetSec * win.playbackRate).toFixed(2));
      if (splitSourceDelta < 0.5 || win.sourceDurationSec - splitSourceDelta < 0.5) {
        return { ok: false, message: "拆镜点距离首尾过近，前后两段均须至少保留 0.5 秒" };
      }
      const splitPoint = Number((win.trimInSec + splitSourceDelta).toFixed(2));
      const secondId = `sh_split_${Date.now()}`;
      const epShots = ws.shots
        .filter((s) => s.episodeId === orig.episodeId)
        .sort((a, b) => a.orderIndex - b.orderIndex);
      const origIdx = epShots.findIndex((s) => s.id === shotId);
      for (const s of epShots) if (s.orderIndex > origIdx) s.orderIndex += 1;
      orig.title = `${orig.title.replace(/\s*[（(][前后]半[）)]$/, "")}（前半）`;
      orig.trimInSec = win.trimInSec;
      orig.trimOutSec = splitPoint;
      orig.durationSec = Number((splitPoint - win.trimInSec).toFixed(2));
      orig.freezeTailSec = 0;
      ws.shots.push({
        ...structuredClone(orig),
        id: secondId,
        orderIndex: origIdx + 1,
        title: `${orig.title.replace(/\s*[（(][前后]半[）)]$/, "")}（后半）`,
        trimInSec: splitPoint,
        trimOutSec: win.trimOutSec,
        durationSec: Number((win.trimOutSec - splitPoint).toFixed(2)),
        freezeTailSec: win.freezeTailSec,
        dialogue: "",
        subtitle: "",
        selectedSpeechTakeId: null,
      });
      return {
        ok: true,
        workspace: structuredClone(ws),
        firstShotId: shotId,
        secondShotId: secondId,
        message: "已拆分为前后两镜（浏览器预览）",
      };
    },
    duplicateShot: async ({ projectId, shotId }) => {
      const ws = workspaces.get(projectId);
      if (!ws) return { ok: false, message: "作品不存在" };
      const orig = ws.shots.find((s) => s.id === shotId);
      if (!orig) return { ok: false, message: "镜头不存在" };
      const newShotId = `sh_dup_${Date.now()}`;
      for (const s of ws.shots) {
        if (s.episodeId === orig.episodeId && s.orderIndex > orig.orderIndex) s.orderIndex += 1;
      }
      ws.shots.push({
        ...structuredClone(orig),
        id: newShotId,
        orderIndex: orig.orderIndex + 1,
        title: `${orig.title} · 副本`,
      });
      return { ok: true, workspace: structuredClone(ws), newShotId, message: "已复制镜头" };
    },
    probeHardwareEncoder: async () => ({
      availableEncoders: ["libx264"],
      selectedAutoEncoder: "libx264",
      label: "CPU 确定性软编（libx264）",
      probedAt: new Date().toISOString(),
    }),
    exportFinishingPack: async () => ({
      ok: false,
      message: "请在桌面端导出专业精剪素材包（4轨WAV + FCPXML + OTIO + ASS）",
    }),
  };
}
