import { describe, expect, it, vi } from "vitest";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useStudioStore } from "../../store/useStudioStore";
import { getDesktopClient } from "../../lib/desktop-client";
import {
  computeLiveTransitionState,
  computePlayheadX,
  computeSegmentLayouts,
  computeSubtitleCueDragPatch,
  computeTrimDragPatch,
  locateTimeAtX,
} from "./timeline-math";
import type { TimelineSegment } from "./useTimelinePlayback";

function makeSeg(input: {
  id: string;
  index: number;
  startSec: number;
  durationSec: number;
  shotDurationSec?: number;
  trimInSec?: number;
  trimOutSec?: number;
  playbackRate?: number;
  seamTransitionType?: Shot["seamTransitionType"];
  seamTransitionSec?: number;
}): TimelineSegment {
  const shotDur = input.shotDurationSec ?? input.durationSec;
  const trimIn = input.trimInSec ?? 0;
  const trimOut = input.trimOutSec ?? trimIn + input.durationSec;
  const rate = input.playbackRate ?? 1;
  const shot: Shot = {
    id: input.id,
    sceneId: "sc_1",
    episodeId: "ep_1",
    orderIndex: input.index + 1,
    title: `镜头 ${input.index + 1}`,
    scale: "中景",
    cameraMove: "固定",
    durationSec: shotDur,
    trimInSec: trimIn,
    trimOutSec: trimOut,
    playbackRate: rate,
    visualPrompt: "",
    negativePrompt: "",
    dialogue: "",
    speaker: "",
    speakerAssetId: null,
    speakerStatus: "confirmed",
    subtitle: "",
    sourceSpan: null,
    keyBeat: false,
    keyBeatReason: "",
    videoPlanMode: "paid_video",
    selectedImageTakeId: null,
    selectedVideoTakeId: null,
    selectedSpeechTakeId: null,
    characterAssetIds: [],
    seamTransitionType: input.seamTransitionType ?? "cut",
    seamTransitionSec: input.seamTransitionSec ?? 0.4,
    audioJcutSec: 0,
    seamSfxType: "none",
    seamSfxVolumeDb: -6,
    updatedAt: "2026-11-30T00:00:00.000Z",
  };
  return {
    shot,
    index: input.index,
    startSec: input.startSec,
    endSec: input.startSec + input.durationSec,
    durationSec: input.durationSec,
    trimInSec: trimIn,
    trimOutSec: trimOut,
    playbackRate: rate,
    freezeTailSec: 0,
    activePlaybackSec: input.durationSec, lastIncludedVideoTimeSec: trimOut - 1 / 30,
    visualTakeId: null, speechTakeId: null, speechOffsetSec: 0, spokenDurationSec: null,
    outgoingTransition: input.seamTransitionType === "dissolve" || input.seamTransitionType === "dip_to_black"
      ? { type: input.seamTransitionType, durationSec: input.seamTransitionSec ?? 0.4, audioCrossfadeMs: input.seamTransitionType === "dissolve" ? (input.seamTransitionSec ?? 0.4) * 1000 : 80,
          overlapReductionSec: input.seamTransitionType === "dissolve" ? input.seamTransitionSec ?? 0.4 : 0 }
      : null,
  };
}

describe("v2.2.0 Phase B — Timeline Zoom, Live Transition, & Drag-Edge Trim Math", () => {
  const segs = [
    makeSeg({ id: "s1", index: 0, startSec: 0, durationSec: 4, seamTransitionType: "dissolve", seamTransitionSec: 0.6 }),
    makeSeg({ id: "s2", index: 1, startSec: 3.4, durationSec: 3, seamTransitionType: "dip_to_black", seamTransitionSec: 0.4 }),
    makeSeg({ id: "s3", index: 2, startSec: 6.4, durationSec: 3 }),
  ];

  it("scales segment layouts across 0.25x..3x zoom and keeps playhead <-> pixel roundtrip accurate", () => {
    const z05 = computeSegmentLayouts(segs, 0.5);
    const z10 = computeSegmentLayouts(segs, 1.0);
    const z20 = computeSegmentLayouts(segs, 2.0);
    expect(z05.trackTotalWidth).toBeLessThan(z10.trackTotalWidth);
    expect(z20.trackTotalWidth).toBeGreaterThan(z10.trackTotalWidth);

    for (const layoutPack of [z05, z10, z20]) {
      const px = computePlayheadX(layoutPack.layouts, 5.5);
      const sec = locateTimeAtX(layoutPack.layouts, px, 10);
      expect(Math.abs(sec - 5.5)).toBeLessThan(0.05);
    }
  });

  it("computes real-time dissolve and dip_to_black overlay opacities around shot seams", () => {
    // Far from seam -> none
    expect(computeLiveTransitionState(segs, 1.5)).toEqual({ type: "none" });

    // Halfway through the finalized 3.4–4.0s dissolve -> 0.5 blend opacity
    const dis = computeLiveTransitionState(segs, 3.7);
    expect(dis.type).toBe("dissolve");
    if (dis.type === "dissolve") {
      expect(dis.blendOpacity).toBeCloseTo(0.5, 2);
      expect(dis.outgoingShotId).toBe("s1");
      expect(dis.incomingShotId).toBe("s2");
    }

    // At the finalized s2 -> s3 dip-to-black seam -> peak opacity 1.0
    const dip = computeLiveTransitionState(segs, 6.4);
    expect(dip.type).toBe("dip_to_black");
    if (dip.type === "dip_to_black") {
      expect(dip.blackOpacity).toBeCloseTo(1.0, 2);
    }
  });

  it("snaps drag-edge trim handles to 0.1s and enforces 0.5s minimum window & [0, durationSec] bounds", () => {
    const seg = makeSeg({ id: "s1", index: 0, startSec: 0, durationSec: 3, shotDurationSec: 5, trimInSec: 1, trimOutSec: 4 });

    // Right handle shrink by -0.84s -> snaps to 3.2s
    expect(computeTrimDragPatch(seg, "right", -0.84)).toEqual({ trimInSec: 1, trimOutSec: 3.2 });
    // Right handle over-extend -> clamps to shotDurationSec (5.0s)
    expect(computeTrimDragPatch(seg, "right", 4.5)).toEqual({ trimInSec: 1, trimOutSec: 5 });
    // Left handle push past trimOut - 0.5 -> clamps at 3.5s
    expect(computeTrimDragPatch(seg, "left", 10)).toEqual({ trimInSec: 3.5, trimOutSec: 4 });
    // Left handle pull past 0 -> clamps at 0
    expect(computeTrimDragPatch(seg, "left", -5)).toEqual({ trimInSec: 0, trimOutSec: 4 });
  });

  it("v2.5.0: preserves split Part B right edge, scales drag by playbackRate, and drags subtitle cue edges cleanly", () => {
    // Split Part B: trimIn=2, trimOut=6, durationSec=4 -> dragging right by -0.1s MUST yield 5.9 (NOT snap to 4.0!)
    const partBSeg = makeSeg({ id: "sB", index: 1, startSec: 2, durationSec: 4, shotDurationSec: 4, trimInSec: 2, trimOutSec: 6 });
    expect(computeTrimDragPatch(partBSeg, "right", -0.1)).toEqual({ trimInSec: 2, trimOutSec: 5.9 });
    expect(computeTrimDragPatch(partBSeg, "right", 1.0, 8.0)).toEqual({ trimInSec: 2, trimOutSec: 7.0 });

    // 2.0x clip: timeline drag +0.5s => +1.0s source; minSourceSpan = 1.0s (0.5s post-playback)
    const fast2xSeg = makeSeg({ id: "s2x", index: 0, startSec: 0, durationSec: 2, shotDurationSec: 4, trimInSec: 0, trimOutSec: 4, playbackRate: 2 });
    expect(computeTrimDragPatch(fast2xSeg, "left", 0.5)).toEqual({ trimInSec: 1.0, trimOutSec: 4 });
    expect(computeTrimDragPatch(fast2xSeg, "left", 5.0)).toEqual({ trimInSec: 3.0, trimOutSec: 4 });

    // 0.5x clip: timeline drag +1.0s => +0.5s source
    const slow05xSeg = makeSeg({ id: "s05x", index: 0, startSec: 0, durationSec: 8, shotDurationSec: 4, trimInSec: 0, trimOutSec: 4, playbackRate: 0.5 });
    expect(computeTrimDragPatch(slow05xSeg, "left", 1.0)).toEqual({ trimInSec: 0.5, trimOutSec: 4 });

    // Subtitle cue edge drag snaps to 0.1s and stays clamped inside [0, shotDuration]
    expect(computeSubtitleCueDragPatch(1.0, 4.0, 6.0, "left", 0.54)).toEqual({ startSec: 1.5, endSec: 4.0 });
    expect(computeSubtitleCueDragPatch(1.0, 4.0, 6.0, "right", 3.5)).toEqual({ startSec: 1.0, endSec: 6.0 });
    expect(computeSubtitleCueDragPatch(1.0, 1.5, 6.0, "left", 2.0)).toEqual({ startSec: 1.3, endSec: 1.5 });
  });
});

describe("v2.2.0 Phase B — 50-Step Coalescing Undo/Redo Command Stack", () => {
  it("coalesces rapid same-key edits, undoes & redoes cleanly, and clears on workspace switch", async () => {
    useEditHistoryStore.getState().clear();
    const baseShot = makeSeg({ id: "s1", index: 0, startSec: 0, durationSec: 4 }).shot;
    const applied: Array<Record<string, unknown>> = [];
    const update = vi.spyOn(getDesktopClient(), "updateShot").mockImplementation(async ({ projectId: _projectId, ...patch }) => {
      applied.push(patch);
      return { ...baseShot, ...patch };
    });

    useStudioStore.setState({
      workspace: {
        project: { id: "proj_1" },
        shots: [baseShot],
      } as unknown as ProjectWorkspace,
      showToast: vi.fn(),
    });

    // Simulate rapid drag coalescing (same shot, same keys within 750ms)
    useEditHistoryStore.getState().recordShotPatch({
      projectId: "proj_1",
      prevShot: baseShot,
      patch: { shotId: "s1", trimInSec: 0, trimOutSec: 3.5 },
    });
    useEditHistoryStore.getState().recordShotPatch({
      projectId: "proj_1",
      prevShot: { ...baseShot, trimOutSec: 3.5 },
      patch: { shotId: "s1", trimInSec: 0, trimOutSec: 2.8 },
    });

    expect(useEditHistoryStore.getState().undoStack).toHaveLength(1);

    const undone = await useEditHistoryStore.getState().undo();
    expect(undone).toBe(true);
    expect(applied[0]).toEqual({ shotId: "s1", trimInSec: 0, trimOutSec: 4 });
    expect(useEditHistoryStore.getState().undoStack).toHaveLength(0);
    expect(useEditHistoryStore.getState().redoStack).toHaveLength(1);

    const redone = await useEditHistoryStore.getState().redo();
    expect(redone).toBe(true);
    expect(applied[1]).toEqual({ shotId: "s1", trimInSec: 0, trimOutSec: 2.8 });

    useEditHistoryStore.getState().clear();
    expect(useEditHistoryStore.getState().undoStack).toHaveLength(0);
    expect(useEditHistoryStore.getState().redoStack).toHaveLength(0);
    update.mockRestore();
  });
});


describe("finalized preview overlap coordinates", () => {
  it("uses the planned overlap and keeps the pixel/time mapping continuous", () => {
    const first = { ...makeSeg({ id: "a", index: 0, startSec: 0, durationSec: 6 }),
      outgoingTransition: { type: "dissolve" as const, durationSec: 0.6, overlapReductionSec: 0.6, audioCrossfadeMs: 600 } };
    const second = { ...makeSeg({ id: "b", index: 1, startSec: 5.4, durationSec: 6 }), outgoingTransition: null };
    const segments = [first, second];
    expect(computeLiveTransitionState(segments, 5.7)).toMatchObject({ type: "dissolve", blendOpacity: expect.closeTo(0.5, 3) });
    expect(computeLiveTransitionState(segments, 6)).toEqual({ type: "none" });
    for (const zoom of [0.25, 1, 3]) {
      const { layouts } = computeSegmentLayouts(segments, zoom);
      for (const time of [0, 5.4, 5.7, 6, 8, 11.4]) {
        expect(locateTimeAtX(layouts, computePlayheadX(layouts, time), 11.4)).toBeCloseTo(time, 2);
      }
    }
  });
});
