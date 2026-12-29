/** Minimal media worker boundary; structurally accepts the timeline compiler's RenderPlan. */
export type MediaTools = { ffmpegPath: string; ffprobePath: string };
export type MediaFrameRate = { num: number; den: number };
export type MediaProbe = {
  kind: "video" | "audio";
  durationTick: number;
  container: string;
  video?: {
    streamIndex: number;
    width: number;
    height: number;
    frameRate: MediaFrameRate;
    frameCount: number;
    constantFrameRate: true;
    startTick: number;
  };
  audio?: {
    streamIndex: number;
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
