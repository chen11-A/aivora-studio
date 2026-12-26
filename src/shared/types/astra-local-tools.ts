import { z } from "zod";
import { ShotPlaybackRateSchema } from "./v24-cinematics";

export const AstraMediaAccessModeSchema = z.enum([
  "description_only",
  "authorized_still_frames",
  "authorized_full_video",
]);
export type AstraMediaAccessMode = z.infer<typeof AstraMediaAccessModeSchema>;

export const AstraSubtitleCueSchema = z.object({
  startSec: z.number().min(0).max(600),
  endSec: z.number().min(0).max(600),
  text: z.string().trim().min(1).max(400),
});

export const AstraLocalToolSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("read_current_shot") }).strict(),
    z.object({ kind: z.literal("show_keyframe"), edge: z.enum(["first", "last"]) }).strict(),
    z.object({ kind: z.literal("preview_timeline") }).strict(),
    z
      .object({
        kind: z.literal("preview_cut"),
        trimInSec: z.number().min(0).max(60),
        trimOutSec: z.number().min(0).max(60),
      })
      .strict(),
    z
      .object({
        kind: z.literal("adjust_speed"),
        playbackRate: ShotPlaybackRateSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("add_subtitle"),
        subtitle: z.string().trim().min(1).max(400),
        dialogueCues: z.array(AstraSubtitleCueSchema).max(32).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("render_preview"),
        scope: z.enum(["shot", "seam"]).default("shot"),
      })
      .strict(),
  ])
  .refine(
    (value) => value.kind !== "preview_cut" || value.trimOutSec > value.trimInSec + 0.2,
    "裁切范围无效（终点须大于起点至少 0.2 秒）",
  );
export type AstraLocalTool = z.infer<typeof AstraLocalToolSchema>;

export type AstraOutboundPayloadAudit = {
  preparedMediaSha256s?: string[];
  accessMode: AstraMediaAccessMode;
  visualConsentGranted: boolean;
  sentTextBytes: number;
  sentImageCount: number;
  sentVideoCount: number;
  sentMediaSha256s: string[];
  outboundNetworkUsed: boolean;
  modelLabel: string;
  note: string;
};

export type AstraToolSuggestionTurn = {
  id: string;
  projectId: string;
  shotId: string;
  instruction: string;
  answer: string;
  tools: AstraLocalTool[];
  rawResponse: string;
  approvedContext: string;
  outboundAudit: AstraOutboundPayloadAudit;
  createdAt: string;
};

export type AstraSuggestToolsInput = {
  projectId: string;
  shotId: string;
  instruction: string;
  mediaAccessMode?: AstraMediaAccessMode;
  visualConsentGranted?: boolean;
  /** Optional explicit JSON response from a local/external session when importing structured suggestions offline. */
  rawModelResponse?: string;
};

export type AstraRunLocalToolInput = {
  projectId: string;
  shotId: string;
  turnId: string;
  toolIndex: number;
  /** Explicit per-tool user consent; must be true to execute. */
  consentGranted: boolean;
};

export type AstraFieldDiff = {
  table: string;
  id: string;
  fields: Array<{ field: string; before: unknown; after: unknown }>;
};

export type AstraLocalToolResult = {
  kind: AstraLocalTool["kind"];
  text?: string;
  mediaPath?: string;
  mediaKind?: "image" | "video";
  diff?: AstraFieldDiff[];
  approvalId?: string;
  subtitleNotice?: string;
  accessMode: AstraMediaAccessMode;
  message: string;
};

export type AstraApplyChangeInput = {
  projectId: string;
  shotId: string;
  turnId: string;
  approvalId: string;
};

export type AstraUndoChangeInput = {
  projectId: string;
  turnId: string;
  changeId: string;
};

export type AstraAppliedChange = {
  id: string;
  shotId: string;
  createdAt: string;
  preview: unknown;
};

export function parseAstraLocalTools(raw: string): AstraLocalTool[] {
  try {
    const text = raw
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    const parsed = JSON.parse(text) as { localTools?: unknown };
    return z.array(AstraLocalToolSchema).max(8).parse(parsed.localTools ?? []);
  } catch {
    return [];
  }
}

export function describeAstraAccessMode(mode: AstraMediaAccessMode): string {
  switch (mode) {
    case "description_only":
      return "仅读取文字描述（严禁外发图片与视频）";
    case "authorized_still_frames":
      return "已授权静帧访问（仅限明确授权的关键帧）";
    case "authorized_full_video":
      return "已授权整段视频访问（需逐次确认）";
  }
}
