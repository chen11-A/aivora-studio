import type { AspectRatio } from "../../shared/types/domain";
import type { FinishingPackFps } from "./finishing-pack";
import { videoDimensions } from "./subtitles";

export type NleClipEvent = {
  index: number;
  shotId: string;
  title: string;
  mediaRelPath: string;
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
};

export type NleExportInput = {
  projectName: string;
  episodeTitle: string;
  aspectRatio: AspectRatio;
  fps: FinishingPackFps;
  totalDurationSec: number;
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

function secToFcpxmlTime(sec: number, fps: FinishingPackFps): string {
  const spec = toRationalTimeSpec(fps);
  const frames = Math.max(0, Math.round(sec * spec.floatRate));
  if (fps === "24000/1001") {
    return `${frames * 1001}/24000s`;
  }
  return `${frames * 100}/3000s`;
}

/**
 * Generates a standards-compliant Final Cut Pro XML v1.10 (`timeline.fcpxml`)
 * compatible with DaVinci Resolve, Final Cut Pro, and Adobe Premiere Pro (via FCPXML import).
 * Includes the primary video spine, 4 aligned 48kHz audio stems (dialogue/ambience/sfx/bgm),
 * and shot-level markers for speed, FX, color grade, and 2D overlays.
 */
export function buildFcpxml110(input: NleExportInput): string {
  const [w, h] = videoDimensions(input.aspectRatio);
  const spec = toRationalTimeSpec(input.fps);
  const totalTime = secToFcpxmlTime(input.totalDurationSec, input.fps);
  const formatId = "r1";
  const formatName = `FFVideoFormat${h}p${input.fps === "24000/1001" ? "2398" : "30"}`;

  const assetLines: string[] = [];
  const clipAssetIdByIndex = new Map<number, string>();
  let rid = 2;

  for (const ev of input.events) {
    const id = `r${rid++}`;
    clipAssetIdByIndex.set(ev.index, id);
    const clipTotal = secToFcpxmlTime(Math.max(ev.sourceOutSec, ev.durationSec), input.fps);
    assetLines.push(
      `    <asset id="${id}" name="${escapeXml(ev.title)}" src="./${escapeXml(ev.mediaRelPath)}" start="0s" duration="${clipTotal}" hasVideo="1" format="${formatId}"/>`,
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
    assetLines.push(
      `    <asset id="${id}" name="${stem.name}" src="./${escapeXml(input.stems[stem.key])}" start="0s" duration="${totalTime}" hasAudio="1" audioSources="1" audioChannels="2" audioRate="48000"/>`,
    );
  }

  const spineLines: string[] = [];
  input.events.forEach((ev, idx) => {
    const ref = clipAssetIdByIndex.get(ev.index)!;
    const offset = secToFcpxmlTime(ev.recordInSec, input.fps);
    const start = secToFcpxmlTime(ev.sourceInSec, input.fps);
    const duration = secToFcpxmlTime(ev.durationSec, input.fps);
    const notes: string[] = [];
    if (Math.abs(ev.playbackRate - 1) > 0.01) notes.push(`speed=${ev.playbackRate}x`);
    if (ev.freezeTailSec > 0.01) notes.push(`freeze=${ev.freezeTailSec}s`);
    if (ev.impactFx !== "none") notes.push(`fx=${ev.impactFx}`);
    if (ev.colorGrade !== "none") notes.push(`grade=${ev.colorGrade}`);
    if (ev.overlayTitle) notes.push(`overlay=${ev.overlayTitle}`);

    const innerLines: string[] = [];
    if (notes.length > 0 || ev.subtitle.trim()) {
      const markerText = [ev.subtitle.trim(), notes.join(" · ")].filter(Boolean).join(" | ");
      innerLines.push(
        `            <marker start="${start}" duration="${spec.frameDuration}" value="${escapeXml(markerText)}"/>`,
      );
    }
    if (idx === 0) {
      // Anchor all 4 aligned 48kHz audio stems to the opening clip at 0s so NLEs keep zero-drift sync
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
  });

  const projTitle = `${input.projectName} - ${input.episodeTitle}`;
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE fcpxml>`,
    `<fcpxml version="1.10">`,
    `  <resources>`,
    `    <format id="${formatId}" name="${formatName}" frameDuration="${spec.frameDuration}" width="${w}" height="${h}" colorSpace="1-1-1 (Rec. 709)"/>`,
    ...assetLines,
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
 * preserving the video track, all 4 audio stem tracks, rational frame rates, and shot metadata.
 */
export function buildOtioTimelineJson(input: NleExportInput): string {
  const spec = toRationalTimeSpec(input.fps);
  const rate = Number(spec.floatRate.toFixed(6));
  const toFrames = (sec: number) => Math.max(0, Math.round(sec * spec.floatRate));
  const totalFrames = Math.max(1, toFrames(input.totalDurationSec));

  const videoClips = input.events.map((ev) => ({
    OTIO_SCHEMA: "Clip.2",
    name: ev.title,
    source_range: {
      OTIO_SCHEMA: "TimeRange.1",
      start_time: { OTIO_SCHEMA: "RationalTime.1", value: toFrames(ev.sourceInSec), rate },
      duration: { OTIO_SCHEMA: "RationalTime.1", value: Math.max(1, toFrames(ev.durationSec)), rate },
    },
    media_reference: {
      OTIO_SCHEMA: "ExternalReference.1",
      target_url: `./${ev.mediaRelPath}`,
      available_range: {
        OTIO_SCHEMA: "TimeRange.1",
        start_time: { OTIO_SCHEMA: "RationalTime.1", value: 0, rate },
        duration: {
          OTIO_SCHEMA: "RationalTime.1",
          value: Math.max(1, toFrames(Math.max(ev.sourceOutSec, ev.durationSec))),
          rate,
        },
      },
    },
    markers: ev.subtitle.trim() || ev.overlayTitle
      ? [
          {
            OTIO_SCHEMA: "Marker.2",
            name: ev.overlayTitle || ev.subtitle.slice(0, 32),
            color: "CYAN",
            marked_range: {
              OTIO_SCHEMA: "TimeRange.1",
              start_time: { OTIO_SCHEMA: "RationalTime.1", value: toFrames(ev.sourceInSec), rate },
              duration: { OTIO_SCHEMA: "RationalTime.1", value: 1, rate },
            },
            metadata: {
              subtitle: ev.subtitle,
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
        playbackRate: ev.playbackRate,
        freezeTailSec: ev.freezeTailSec,
        impactFx: ev.impactFx,
        colorGrade: ev.colorGrade,
      },
    },
  }));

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
    },
    tracks: {
      OTIO_SCHEMA: "Stack.1",
      name: "tracks",
      children: [
        {
          OTIO_SCHEMA: "Track.1",
          name: "V1_Video",
          kind: "Video",
          children: videoClips,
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
