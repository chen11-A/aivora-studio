import { planShotSplit, splitShotTextByTiming } from "@shared/shot-split-math";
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
      const plan = planShotSplit(orig, splitOffsetSec);
      if (!plan.ok) return { ok: false, message: plan.reason };
      const { origWin: win, splitTimelineSec, splitPointSource, partADur, partBDur } = plan;
      const textSplit = splitShotTextByTiming({
        dialogue: orig.dialogue,
        subtitle: orig.subtitle,
        dialogueCues: orig.dialogueCues ?? [],
        splitTimelineSec,
        totalDurationSec: win.effectiveDurationSec,
      });
      const snapshot = {
        episodeId: orig.episodeId,
        title: orig.title,
        durationSec: orig.durationSec,
        trimInSec: orig.trimInSec,
        trimOutSec: orig.trimOutSec,
        speechOffsetSec: orig.speechOffsetSec ?? 0,
        speechTrimEndSec: orig.speechTrimEndSec ?? null,
        dialogue: orig.dialogue,
        subtitle: orig.subtitle,
        dialogueCues: structuredClone(orig.dialogueCues ?? []),
        subtitleAlignmentStatus: orig.subtitleAlignmentStatus ?? ("aligned" as const),
        speaker: orig.speaker,
        speakerAssetId: orig.speakerAssetId,
        speakerStatus: orig.speakerStatus,
        freezeTailSec: win.freezeTailSec,
        seamTransitionType: orig.seamTransitionType ?? "cut",
        seamTransitionSec: orig.seamTransitionSec ?? 0.4,
        audioJcutSec: orig.audioJcutSec ?? 0,
        seamSfxType: orig.seamSfxType ?? "none",
        seamSfxVolumeDb: orig.seamSfxVolumeDb ?? -10,
        actionSfxCues: structuredClone(orig.actionSfxCues ?? []),
        overlayCard: orig.overlayCard ? structuredClone(orig.overlayCard) : null,
      };
      const speechBoundary = Number(((orig.speechOffsetSec ?? 0) + splitTimelineSec).toFixed(3));
      const secondId = `sh_split_${Date.now()}`;
      const epShots = ws.shots
        .filter((s) => s.episodeId === orig.episodeId)
        .sort((a, b) => a.orderIndex - b.orderIndex);
      const origIdx = epShots.findIndex((s) => s.id === shotId);
      for (const s of epShots) if (s.orderIndex > origIdx) s.orderIndex += 1;
      const partBClone = structuredClone(orig);
      orig.title = `${orig.title.replace(/\s*[（(][前后]半[）)]$/, "")}（前半）`;
      orig.trimInSec = win.trimInSec;
      orig.trimOutSec = splitPointSource;
      orig.durationSec = partADur;
      orig.speechTrimEndSec = speechBoundary;
      orig.dialogue = textSplit.partADialogue;
      orig.subtitle = textSplit.partASubtitle;
      orig.dialogueCues = textSplit.partACues;
      orig.subtitleAlignmentStatus = textSplit.partAAlignmentStatus;
      orig.freezeTailSec = 0;
      orig.seamTransitionType = "cut";
      orig.audioJcutSec = 0;
      orig.seamSfxType = "none";
      ws.shots.push({
        ...partBClone,
        id: secondId,
        orderIndex: origIdx + 1,
        title: `${snapshot.title.replace(/\s*[（(][前后]半[）)]$/, "")}（后半）`,
        trimInSec: splitPointSource,
        trimOutSec: win.trimOutSec,
        durationSec: partBDur,
        speechOffsetSec: speechBoundary,
        speechTrimEndSec: snapshot.speechTrimEndSec,
        dialogue: textSplit.partBDialogue,
        subtitle: textSplit.partBSubtitle,
        dialogueCues: textSplit.partBCues,
        subtitleAlignmentStatus: textSplit.partBAlignmentStatus,
        impactFx: "none",
        freezeTailSec: win.freezeTailSec,
      });
      return {
        ok: true,
        workspace: structuredClone(ws),
        firstShotId: shotId,
        secondShotId: secondId,
        snapshot,
        subtitleAlignment: textSplit.overallAlignment,
        message:
          textSplit.overallAlignment === "needs_review"
            ? "已拆镜；因缺少逐词时间戳，字幕已标为「待核对」（浏览器预览）"
            : "已拆分为前后两镜（浏览器预览）",
      };
    },
    unsplitShot: async ({ projectId, firstShotId, secondShotId, snapshot }) => {
      const ws = workspaces.get(projectId);
      if (!ws) return { ok: false, message: "作品不存在" };
      const first = ws.shots.find((s) => s.id === firstShotId);
      if (!first) return { ok: false, message: "原前半段镜头不存在" };
      Object.assign(first, snapshot);
      ws.shots = ws.shots.filter((s) => s.id !== secondShotId);
      ws.shots
        .filter((s) => s.episodeId === snapshot.episodeId)
        .sort((a, b) => a.orderIndex - b.orderIndex)
        .forEach((s, idx) => {
          s.orderIndex = idx;
        });
      return { ok: true, workspace: structuredClone(ws), message: "已撤销拆镜" };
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
    autoAlignShotSubtitles: async () => ({
      ok: false,
      message: "按配音自动对齐字幕需在桌面端使用本地 FFmpeg 运行",
    }),
    importEpisodeSrtSubtitles: async () => ({
      ok: false,
      message: "导入 SRT 字幕时间戳需在桌面端运行",
    }),
    setEpisodeSubtitleCues: async ({ projectId, episodeId, subtitleCues }) => {
      const ws = workspaces.get(projectId);
      if (!ws) return { ok: false, message: "作品不存在" };
      const ep = ws.episodes.find((e) => e.id === episodeId);
      if (!ep) return { ok: false, message: "分集不存在" };
      ep.subtitleCues = structuredClone(subtitleCues);
      return { ok: true, workspace: structuredClone(ws), message: "已更新整集字幕轨" };
    },
    exportFinishingPack: async () => ({
      ok: false,
      message: "请在桌面端导出专业精剪素材包（4轨WAV + FCPXML + OTIO + ASS）",
    }),
  };
}
