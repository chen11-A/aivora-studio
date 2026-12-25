import { z } from "zod";

export const AstraLocalToolSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("read_current_shot") }).strict(),
  z.object({ kind: z.literal("show_keyframe"), edge: z.enum(["first", "last"]) }).strict(),
  z.object({ kind: z.literal("preview_timeline") }).strict(),
  z.object({ kind: z.literal("preview_cut"), trimInSec: z.number().min(0).max(60), trimOutSec: z.number().min(0).max(60) }).strict(),
]).refine((value) => value.kind !== "preview_cut" || value.trimOutSec > value.trimInSec + 0.2, "裁切范围无效");
export type AstraLocalTool = z.infer<typeof AstraLocalToolSchema>;
export type AstraLocalToolRequest = { projectId: string; shotId: string; turnId: string; toolIndex: number };
export type AstraLocalToolResult = { kind: AstraLocalTool["kind"]; text?: string; mediaPath?: string; approvalId?: string; message: string };
export function parseAstraLocalTools(raw: string): AstraLocalTool[] {
  try {
    const text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    const parsed = JSON.parse(text) as { localTools?: unknown };
    return z.array(AstraLocalToolSchema).max(8).parse(parsed.localTools ?? []);
  } catch { return []; }
}
