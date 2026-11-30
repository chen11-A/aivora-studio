import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AspectRatio } from "../../shared/types/domain";
import type { FinishingPackFps } from "./finishing-pack";
import { videoDimensions } from "./subtitles";

export type NleOutgoingTransition = {
  type: "dissolve" | "dip_to_black";
  durationSec: number;
  overlapReductionSec: number;
};

export type NleClipEvent = {
  index: number;
  shotId: string;
  title: string;
  mediaRelPath: string;
  /** Conformed clip duration (seconds) of the delivered file in `media/SHOT_XXX.mp4`. */
  sourceInSec: number;
  sourceOutSec: number;
  recordInSec: number;
  recordOutSec: number;
  durationSec: number;
  playbackRate: number;
  freezeTailSec: number;
  impactFx: string;
  colorGrade: string;
  subtitle: string;
  overlayTitle?: string;
  conformedMedia?: boolean;
  outgoingTransition?: NleOutgoingTransition | null;
};

export type NleExportInput = {
  projectName: string;
  episodeTitle: string;
  aspectRatio: AspectRatio;
  fps: FinishingPackFps;
  totalDurationSec: number;
  /** Absolute path to the Finishing Pack directory so FCPXML 1.10 `<media-rep>` emits valid `file://` URLs. */
  packDir?: string;
  events: NleClipEvent[];
  stems: {
    dialogue: string;
    ambience: string;
    sfx: string;
    bgm: string;
  };
};

function escapeXml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function deterministicUid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex").toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function resolveFcpxmlMediaUrl(packDir: string | undefined, relPath: string): string {
  if (packDir) {
    return pathToFileURL(path.resolve(packDir, relPath)).href;
  }
  const encoded = relPath
    .replaceAll("\\", "/")
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  return `file://./${encoded}`;
}

function toRationalTimeSpec(fps: FinishingPackFps): {
  frameDuration: string;
  fpsNum: number;
  fpsDen: number;
  floatRate: number;
} {
  if (fps === "24000/1001") {
    return {
      frameDuration: "1001/24000s",
      fpsNum: 24000,
      fpsDen: 1001,
      floatRate: 24000 / 1001,
    };
  }
  return {
    frameDuration: "100/3000s",
    fpsNum: 30,
    fpsDen: 1,
    floatRate: 30,
  };
}

function framesToFcpxmlTime(frames: number, fps: FinishingPackFps): string {
  const safe = Math.max(0, Math.round(frames));
  if (safe === 0) return "0s";
  if (fps === "24000/1001") {
    return `${safe * 1001}/24000s`;
  }
  return `${safe * 100}/3000s`;
}

type FramePlannedClip = {
  ev: NleClipEvent;
  availableFrames: number;
  sourceInFrames: number;
  spineDurationFrames: number;
  spineOffsetFrames: number;
  outDissolveTotalFrames: number;
  outDissolveHalfAFrames: number;
  outDissolveHalfBFrames: number;
};

/**
 * Computes frame-accurate spine timing for both FCPXML 1.10 and OTIO so:
 * - Dissolve transitions split overlap frames across Clip A tail (`outHalfA`) and Clip B head (`inHalfB`).
 * - `sum(spineDurationFrames)` equals the EXACT finalized transition-realigned sequence duration.
 * - Every clip's conformed `availableFrames` strictly covers `sourceInFrames + spineDurationFrames + outHalfA`
 *   (zero insufficient-handle warnings in Final Cut Pro / DaVinci Resolve / Premiere Pro).
 */
function planFrameAccurateSpine(events: ReadonlyArray<NleClipEvent>, floatRate: number): {
  clips: FramePlannedClip[];
  totalSequenceFrames: number;
} {
  const toFrames = (sec: number) => Math.max(0, Math.round(sec * floatRate));
  const rawTotalFrames = events.map((ev) => {
    const baseDur = ev.conformedMedia ? ev.durationSec : Math.max(ev.sourceOutSec, ev.durationSec);
    return Math.max(2, toFrames(baseDur));
  });
  const clipOwnFrames = events.map((ev) => Math.max(2, toFrames(ev.durationSec)));

  const dissolvePairs: Array<{ total: number; halfA: number; halfB: number }> = events.map((ev, idx) => {
    if (idx >= events.length - 1) return { total: 0, halfA: 0, halfB: 0 };
    const tr = ev.outgoingTransition;
    if (!tr || tr.type !== "dissolve" || tr.overlapReductionSec <= 0.01) {
      return { total: 0, halfA: 0, halfB: 0 };
    }
    const maxAllowed = Math.max(0, Math.min(clipOwnFrames[idx]! - 2, clipOwnFrames[idx + 1]! - 2));
    const total = Math.min(maxAllowed, Math.max(2, toFrames(tr.overlapReductionSec)));
    const halfA = Math.ceil(total / 2);
    const halfB = total - halfA;
    return { total, halfA, halfB };
  });

  const clips: FramePlannedClip[] = [];
  let cursorFrames = 0;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    const inHalf = i > 0 ? dissolvePairs[i - 1]!.halfB : 0;
    const outPair = dissolvePairs[i]!;
    const outHalf = outPair.halfA;
    const ownFrames = clipOwnFrames[i]!;
    const baseSourceIn = ev.conformedMedia ? 0 : toFrames(ev.sourceInSec);
    const sourceInFrames = baseSourceIn + inHalf;
    const spineDurationFrames = Math.max(1, ownFrames - inHalf - outHalf);
    const availableFrames = Math.max(rawTotalFrames[i]!, sourceInFrames + spineDurationFrames + outHalf);

    clips.push({
      ev,
      availableFrames,
      sourceInFrames,
      spineDurationFrames,
      spineOffsetFrames: cursorFrames,
      outDissolveTotalFrames: outPair.total,
      outDissolveHalfAFrames: outPair.halfA,
      outDissolveHalfBFrames: outPair.halfB,
    });
    cursorFrames += spineDurationFrames;
  }

  return { clips, totalSequenceFrames: Math.max(1, cursorFrames) };
}

/**
 * Generates an Apple DTD-compliant Final Cut Pro XML v1.10 (`timeline.fcpxml`) compatible with
 * Final Cut Pro, DaVinci Resolve, and Adobe Premiere Pro:
 * - Strictly uses FCPXML 1.9+/1.10 `<asset ...><media-rep kind="original-media" src="file://..."/></asset>`
 *   (NEVER legacy `<asset src="..."/>`).
 * - Emits real `<transition>` elements for `dissolve` seams with exact handle offsets matching
 *   the finalized MP4 timeline duration.
 * - Anchors all 4 aligned 48kHz audio stems (dialogue / ambience / sfx / bgm) at 0s with zero drift.
 */
export function buildFcpxml110(input: NleExportInput): string {
  const [w, h] = videoDimensions(input.aspectRatio);
  const spec = toRationalTimeSpec(input.fps);
  const planned = planFrameAccurateSpine(input.events, spec.floatRate);
  const totalFrames = Math.max(1, planned.totalSequenceFrames);
  const totalTime = framesToFcpxmlTime(totalFrames, input.fps);
  const formatId = "r1";
  const formatName = `FFVideoFormat${h}p${input.fps === "24000/1001" ? "2398" : "30"}`;
  const hasAnyDissolve = planned.clips.some((c) => c.outDissolveTotalFrames > 0);
  const dissolveEffectId = "r_dissolve";

  const resourceLines: string[] = [
    `    <format id="${formatId}" name="${formatName}" frameDuration="${spec.frameDuration}" width="${w}" height="${h}" colorSpace="1-1-1 (Rec. 709)"/>`,
  ];
  if (hasAnyDissolve) {
    resourceLines.push(
      `    <effect id="${dissolveEffectId}" name="Cross Dissolve" uid=".../Transitions.localized/Dissolves.localized/Cross Dissolve.localized/Cross Dissolve.motr"/>`,
    );
  }

  const clipAssetIdByIndex = new Map<number, string>();
  let rid = 2;

  for (const item of planned.clips) {
    const id = `r${rid++}`;
    clipAssetIdByIndex.set(item.ev.index, id);
    const clipTotal = framesToFcpxmlTime(item.availableFrames, input.fps);
    const mediaUrl = resolveFcpxmlMediaUrl(input.packDir, item.ev.mediaRelPath);
    const uid = deterministicUid(`clip:${item.ev.shotId}:${item.ev.mediaRelPath}`);
    resourceLines.push(
      `    <asset id="${id}" name="${escapeXml(item.ev.title)}" uid="${uid}" start="0s" duration="${clipTotal}" hasVideo="1" format="${formatId}">`,
      `      <media-rep kind="original-media" src="${escapeXml(mediaUrl)}"/>`,
      `    </asset>`,
    );
  }

  const stemDefs: Array<{ key: keyof NleExportInput["stems"]; role: string; name: string; lane: number }> = [
    { key: "dialogue", role: "dialogue", name: "01_dialogue", lane: -1 },
    { key: "ambience", role: "effects.ambience", name: "02_ambience", lane: -2 },
    { key: "sfx", role: "effects", name: "03_sfx", lane: -3 },
    { key: "bgm", role: "music", name: "04_bgm", lane: -4 },
  ];
  const stemAssetIds = new Map<string, string>();
  for (const stem of stemDefs) {
    const id = `r${rid++}`;
    stemAssetIds.set(stem.key, id);
    const stemUrl = resolveFcpxmlMediaUrl(input.packDir, input.stems[stem.key]);
    const uid = deterministicUid(`stem:${stem.key}:${input.stems[stem.key]}`);
    resourceLines.push(
      `    <asset id="${id}" name="${stem.name}" uid="${uid}" start="0s" duration="${totalTime}" hasAudio="1" audioSources="1" audioChannels="2" audioRate="48000">`,
      `      <media-rep kind="original-media" src="${escapeXml(stemUrl)}"/>`,
      `    </asset>`,
    );
  }

  const spineLines: string[] = [];
  planned.clips.forEach((item, idx) => {
    const { ev } = item;
    const ref = clipAssetIdByIndex.get(ev.index)!;
    const offset = framesToFcpxmlTime(item.spineOffsetFrames, input.fps);
    const start = framesToFcpxmlTime(item.sourceInFrames, input.fps);
    const duration = framesToFcpxmlTime(item.spineDurationFrames, input.fps);

    const notes: string[] = [];
    if (ev.conformedMedia) notes.push("conformed=BT709");
    if (Math.abs(ev.playbackRate - 1) > 0.01) notes.push(`speed=${ev.playbackRate}x`);
    if (ev.freezeTailSec > 0.01) notes.push(`freeze=${ev.freezeTailSec}s`);
    if (ev.impactFx !== "none") notes.push(`fx=${ev.impactFx}`);
    if (ev.colorGrade !== "none") notes.push(`grade=${ev.colorGrade}`);
    if (ev.outgoingTransition?.type === "dip_to_black") {
      notes.push(`dip_to_black=${ev.outgoingTransition.durationSec}s`);
    }
    if (ev.overlayTitle) notes.push(`overlay=${ev.overlayTitle}`);

    const innerLines: string[] = [];
    if (notes.length > 0 || ev.subtitle.trim()) {
      const markerText = [ev.subtitle.trim(), notes.join(" · ")].filter(Boolean).join(" | ");
      innerLines.push(
        `            <marker start="${start}" duration="${spec.frameDuration}" value="${escapeXml(markerText)}"/>`,
      );
    }
    if (idx === 0) {
      // Anchor all 4 aligned 48kHz audio stems to the opening clip at sequence 0s for zero-drift sync
      for (const stem of stemDefs) {
        const stemRef = stemAssetIds.get(stem.key)!;
        innerLines.push(
          `            <asset-clip ref="${stemRef}" lane="${stem.lane}" offset="${start}" name="${stem.name}" start="0s" duration="${totalTime}" role="${stem.role}"/>`,
        );
      }
    }

    if (innerLines.length > 0) {
      spineLines.push(
        `          <asset-clip ref="${ref}" offset="${offset}" name="${escapeXml(ev.title)}" start="${start}" duration="${duration}" format="${formatId}">`,
        ...innerLines,
        `          </asset-clip>`,
      );
    } else {
      spineLines.push(
        `          <asset-clip ref="${ref}" offset="${offset}" name="${escapeXml(ev.title)}" start="${start}" duration="${duration}" format="${formatId}"/>`,
      );
    }

    if (item.outDissolveTotalFrames > 0) {
      const cutPointFrames = item.spineOffsetFrames + item.spineDurationFrames;
      const transOffset = framesToFcpxmlTime(
        Math.max(0, cutPointFrames - item.outDissolveHalfAFrames),
        input.fps,
      );
      const transDuration = framesToFcpxmlTime(item.outDissolveTotalFrames, input.fps);
      spineLines.push(
        `          <transition name="Cross Dissolve" offset="${transOffset}" duration="${transDuration}">`,
        `            <filter-video ref="${dissolveEffectId}" name="Cross Dissolve"/>`,
        `          </transition>`,
      );
    }
  });

  const projTitle = `${input.projectName} - ${input.episodeTitle}`;
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE fcpxml>`,
    `<fcpxml version="1.10">`,
    `  <resources>`,
    ...resourceLines,
    `  </resources>`,
    `  <library>`,
    `    <event name="${escapeXml(input.projectName)}">`,
    `      <project name="${escapeXml(projTitle)}">`,
    `        <sequence format="${formatId}" duration="${totalTime}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">`,
    `          <spine>`,
    ...spineLines,
    `          </spine>`,
    `        </sequence>`,
    `      </project>`,
    `    </event>`,
    `  </library>`,
    `</fcpxml>`,
    ``,
  ].join("\n");
}

/**
 * Generates a valid OpenTimelineIO (`Timeline.1`) JSON document (`timeline.otio`)
 * preserving the conformed video track (with real `Transition.1` elements for dissolves),
 * all 4 aligned 48kHz audio stem tracks, rational frame rates, and shot metadata.
 */
export function buildOtioTimelineJson(input: NleExportInput): string {
  const spec = toRationalTimeSpec(input.fps);
  const rate = Number(spec.floatRate.toFixed(6));
  const planned = planFrameAccurateSpine(input.events, spec.floatRate);
  const totalFrames = Math.max(1, planned.totalSequenceFrames);

  const videoChildren: Array<Record<string, unknown>> = [];
  for (const item of planned.clips) {
    const { ev } = item;
    videoChildren.push({
      OTIO_SCHEMA: "Clip.2",
      name: ev.title,
      source_range: {
        OTIO_SCHEMA: "TimeRange.1",
        start_time: { OTIO_SCHEMA: "RationalTime.1", value: item.sourceInFrames, rate },
        duration: { OTIO_SCHEMA: "RationalTime.1", value: item.spineDurationFrames, rate },
      },
      media_reference: {
        OTIO_SCHEMA: "ExternalReference.1",
        target_url: `./${ev.mediaRelPath}`,
        available_range: {
          OTIO_SCHEMA: "TimeRange.1",
          start_time: { OTIO_SCHEMA: "RationalTime.1", value: 0, rate },
          duration: { OTIO_SCHEMA: "RationalTime.1", value: item.availableFrames, rate },
        },
      },
      markers:
        ev.subtitle.trim() || ev.overlayTitle
          ? [
              {
                OTIO_SCHEMA: "Marker.2",
                name: ev.overlayTitle || ev.subtitle.slice(0, 32),
                color: "CYAN",
                marked_range: {
                  OTIO_SCHEMA: "TimeRange.1",
                  start_time: { OTIO_SCHEMA: "RationalTime.1", value: item.sourceInFrames, rate },
                  duration: { OTIO_SCHEMA: "RationalTime.1", value: 1, rate },
                },
                metadata: {
                  subtitle: ev.subtitle,
                  conformedMedia: Boolean(ev.conformedMedia),
                  playbackRate: ev.playbackRate,
                  freezeTailSec: ev.freezeTailSec,
                  impactFx: ev.impactFx,
                  colorGrade: ev.colorGrade,
                },
              },
            ]
          : [],
      metadata: {
        aivora: {
          shotId: ev.shotId,
          conformedMedia: Boolean(ev.conformedMedia),
          playbackRate: ev.playbackRate,
          freezeTailSec: ev.freezeTailSec,
          impactFx: ev.impactFx,
          colorGrade: ev.colorGrade,
          outgoingTransition: ev.outgoingTransition ?? null,
        },
      },
    });

    if (item.outDissolveTotalFrames > 0) {
      videoChildren.push({
        OTIO_SCHEMA: "Transition.1",
        name: "Cross Dissolve",
        transition_type: "SMPTE_Dissolve",
        in_offset: { OTIO_SCHEMA: "RationalTime.1", value: item.outDissolveHalfAFrames, rate },
        out_offset: { OTIO_SCHEMA: "RationalTime.1", value: item.outDissolveHalfBFrames, rate },
        metadata: {
          aivora: { durationFrames: item.outDissolveTotalFrames },
        },
      });
    }
  }

  const audioTrack = (name: string, relPath: string) => ({
    OTIO_SCHEMA: "Track.1",
    name,
    kind: "Audio",
    children: [
      {
        OTIO_SCHEMA: "Clip.2",
        name,
        source_range: {
          OTIO_SCHEMA: "TimeRange.1",
          start_time: { OTIO_SCHEMA: "RationalTime.1", value: 0, rate },
          duration: { OTIO_SCHEMA: "RationalTime.1", value: totalFrames, rate },
        },
        media_reference: {
          OTIO_SCHEMA: "ExternalReference.1",
          target_url: `./${relPath}`,
          available_range: {
            OTIO_SCHEMA: "TimeRange.1",
            start_time: { OTIO_SCHEMA: "RationalTime.1", value: 0, rate },
            duration: { OTIO_SCHEMA: "RationalTime.1", value: totalFrames, rate },
          },
        },
      },
    ],
  });

  const timeline = {
    OTIO_SCHEMA: "Timeline.1",
    name: `${input.projectName} - ${input.episodeTitle}`,
    global_start_time: { OTIO_SCHEMA: "RationalTime.1", value: 0, rate },
    metadata: {
      generator: "AIVORA Studio v2.4",
      aspectRatio: input.aspectRatio,
      rationalFps: input.fps,
      conformedMedia: true,
    },
    tracks: {
      OTIO_SCHEMA: "Stack.1",
      name: "tracks",
      children: [
        {
          OTIO_SCHEMA: "Track.1",
          name: "V1_Video",
          kind: "Video",
          children: videoChildren,
        },
        audioTrack("A1_Dialogue", input.stems.dialogue),
        audioTrack("A2_Ambience", input.stems.ambience),
        audioTrack("A3_SFX", input.stems.sfx),
        audioTrack("A4_BGM", input.stems.bgm),
      ],
    },
  };

  return JSON.stringify(timeline, null, 2) + "\n";
}
