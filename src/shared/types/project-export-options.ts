import { z } from "zod";

export const ProjectExportOptionsSchema = z.object({
  aigcLabeling: z.boolean().default(false),
  aigcLabelText: z.string().max(120).default("AI生成"),
  autoRoomTone: z.boolean().default(false),
  encoderPreference: z.enum(["auto", "cpu_only"]).default("auto"),
});

export type ProjectExportOptions = z.infer<typeof ProjectExportOptionsSchema>;

export type ProjectExportOptionsRecord = {
  options: ProjectExportOptions;
  revision: number;
  contentSha256: string;
  updatedAt: string | null;
};
