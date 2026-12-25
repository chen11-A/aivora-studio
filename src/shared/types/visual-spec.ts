import { z } from "zod";

export const VisualSpecScopeSchema = z.enum(["project", "scene", "shot"]);
export type VisualSpecScope = z.infer<typeof VisualSpecScopeSchema>;

export const VisualSpecContentSchema = z.object({
  palette: z.string().max(2000).default(""),
  materials: z.string().max(2000).default(""),
  lighting: z.string().max(2000).default(""),
  composition: z.string().max(2000).default(""),
  exceptions: z.string().max(2000).default(""),
  referenceAssetIds: z.array(z.string().min(1).max(120)).max(40).default([]),
});
export type VisualSpecContent = z.infer<typeof VisualSpecContentSchema>;
export type VisualSpecContentInput = z.input<typeof VisualSpecContentSchema>;

export const VisualSpecVersionSchema = z.object({
  projectId: z.string().min(1),
  scope: VisualSpecScopeSchema,
  scopeId: z.string().min(1),
  revision: z.number().int().min(1),
  content: VisualSpecContentSchema,
  contentSha256: z.string().min(1),
  reason: z.string(),
  frozen: z.boolean().default(false),
  createdAt: z.string(),
});
export type VisualSpecVersion = z.infer<typeof VisualSpecVersionSchema>;

export const VisualSpecLayerSummarySchema = z.object({
  scope: VisualSpecScopeSchema,
  scopeId: z.string().min(1),
  revision: z.number().int().min(1),
  contentSha256: z.string().min(1),
  frozen: z.boolean(),
});
export type VisualSpecLayerSummary = z.infer<typeof VisualSpecLayerSummarySchema>;

export const VisualSpecReferenceSummarySchema = z.object({
  assetId: z.string().min(1),
  name: z.string(),
  mediaPath: z.string().nullable(),
  mediaSha256: z.string().nullable(),
  fileSha256: z.string().nullable(),
});
export type VisualSpecReferenceSummary = z.infer<typeof VisualSpecReferenceSummarySchema>;

export const VisualSpecFieldSourcesSchema = z.object({
  palette: VisualSpecScopeSchema.nullable(),
  materials: VisualSpecScopeSchema.nullable(),
  lighting: VisualSpecScopeSchema.nullable(),
  composition: VisualSpecScopeSchema.nullable(),
});
export type VisualSpecFieldSources = z.infer<typeof VisualSpecFieldSourcesSchema>;

export const EffectiveVisualSpecSchema = z.object({
  projectId: z.string().min(1),
  shotId: z.string().min(1),
  sceneId: z.string().min(1),
  layers: z.array(VisualSpecLayerSummarySchema),
  effective: VisualSpecContentSchema,
  fieldSources: VisualSpecFieldSourcesSchema,
  references: z.array(VisualSpecReferenceSummarySchema),
  digest: z.string().min(1),
  hasFrozenLayer: z.boolean(),
});
export type EffectiveVisualSpec = z.infer<typeof EffectiveVisualSpecSchema>;

export type VisualSpecAffectedScene = {
  id: string;
  episodeId: string;
  title: string;
  hasOwnSpec: boolean;
  frozen: boolean;
};

export type VisualSpecAffectedShot = {
  id: string;
  episodeId: string;
  sceneId: string;
  title: string;
  hasOwnSpec: boolean;
  frozen: boolean;
  existingTakeCount: number;
};

export type VisualSpecImpactReport = {
  projectId: string;
  scope: VisualSpecScope;
  scopeId: string;
  affectedScenes: VisualSpecAffectedScene[];
  affectedShots: VisualSpecAffectedShot[];
  note: string;
};

export type TakeVisualSpecProvenance = {
  takeId: string;
  projectId: string;
  shotId: string;
  effectiveSpecDigest: string;
  snapshotJson: string;
  resolvedAt: string;
};

export type SaveVisualSpecVersionInput = {
  projectId: string;
  scope: VisualSpecScope;
  scopeId: string;
  expectedRevision: number;
  content: VisualSpecContentInput;
  reason?: string;
  frozen?: boolean;
};

export type FreezeVisualSpecVersionInput = {
  projectId: string;
  scope: VisualSpecScope;
  scopeId: string;
  expectedRevision: number;
};

export type SaveVisualSpecVersionResult = {
  version: VisualSpecVersion;
  impact: VisualSpecImpactReport;
};
