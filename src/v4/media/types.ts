/** Minimal media worker boundary; structurally accepts the timeline compiler's RenderPlan. */
export type MediaTools = { ffmpegPath: string; ffprobePath: string };
export type MediaFrameRate = { num: number; den: number };
export type MediaProbe = {
  kind: "video" | "audio" | "image";
  durationTick: number;
  container: string;
  /** A single decoded PNG or JPEG has no intrinsic timeline duration. */
  image?: { streamIndex: number; width: number; height: number };
  video?: {
    streamIndex: number;
    codec?: string;
    width: number;
    height: number;
    frameRate: MediaFrameRate;
    frameCount: number;
    constantFrameRate: true;
    startTick: number;
  };
  audio?: {
    streamIndex: number;
    codec?: string;
    sampleRate: number;
    channels: number;
    startTick: number;
    durationTick: number;
  };
};
export type ImportedMedia = {
  id: string;
  kind: MediaProbe["kind"];
  name: string;
  relativePath: string;
  sha256: string;
  byteLength: number;
  durationTick: number;
  probe: MediaProbe;
};
export type ExportResult = {
  path: string;
  sha256: string;
  byteLength: number;
  probe: MediaProbe;
};
export type {
  RenderSpan as MediaSpan,
  VideoRenderSpan as MediaVideoSpan,
  RenderPlan as MediaRenderPlan,
} from "../timeline";
export type ResolveMedia = (assetId: string) => string | Promise<string>;

import type { OverlayPlan } from "../overlay/domain";
import type { SubtitleRenderOptions } from "./subtitle-render";
import type { LoudnessMeasurement, LoudnessReport, LoudnessTarget } from "./loudness";
export type { SubtitleRenderOptions, LoudnessReport, LoudnessTarget, LoudnessMeasurement };
/** Export-only picture comparison. The source window is absolute and inclusive.
 * Motion anchors are zero-based relative to first and to the output clip respectively.
 */
export interface LetterTrial {
  clipId: string;
  first: number;
  last: number;
  /** Start the approach this many source frames after first. All anchors retain their original basis. */
  leadInOffset?: number;
  touch?: { source: number; output: number };
  sourceStart: number;
  sourceStable: number;
  outputStart: number;
  outputStable: number;
  outputFrames: number;
}
export interface MediaRenderOptions {
  letterTrial?: LetterTrial;
  shadowOverlaySha?: string;
  dialogueWindows?: readonly import("./dialogue-coverage").DialogueWindow[];
  overlay?: OverlayPlan;
  subtitles?: SubtitleRenderOptions;
  loudness?: LoudnessTarget;
  preferHardwareEncode?: boolean;
}
export type MediaExportResult = ExportResult & { loudness?: LoudnessReport };
