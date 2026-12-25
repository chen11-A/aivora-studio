import { z } from "zod";

export const VisualSpecScopeSchema = z.enum(["project", "scene", "shot"]);
export type VisualSpecScope = z.infer<typeof VisualSpecScopeSchema>;
export const VisualSpecContentSchema = z.object({
  palette: z.string().max(2000).default(""),
  materials: z.string().max(2000).default(""),
  lighting: z.string().max(2000).default(""),
  composition: z.string().max(2000).default(""),
  exceptions: z.string().max(2000).default(""),
  referenceAssetIds: z.array(z.string().min(1).max(100)).max(40).default([]),
});
export type VisualSpecContent = z.infer<typeof VisualSpecContentSchema>;
export const VisualSpecVersionSchema = z.object({
  projectId: z.string(), scope: VisualSpecScopeSchema, scopeId: z.string(), revision: z.number().int().min(1),
  content: VisualSpecContentSchema, contentSha256: z.string(), reason: z.string(), createdAt: z.string(),
});
export type VisualSpecVersion = z.infer<typeof VisualSpecVersionSchema>;
export const VisualSpecSnapshotSchema = z.object({
  layers: z.array(z.object({ scope: VisualSpecScopeSchema, scopeId: z.string(), revision: z.number().int().min(1), contentSha256: z.string() })),
  effective: VisualSpecContentSchema,
  references: z.array(z.object({ assetId: z.string(), name: z.string(), mediaPath: z.string().nullable(), mediaSha256: z.string().nullable(), updatedAt: z.string(), fileSha256: z.string().nullable() })),
});
export type VisualSpecSnapshot = z.infer<typeof VisualSpecSnapshotSchema>;
