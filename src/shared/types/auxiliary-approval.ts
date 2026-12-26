export type AuxiliaryActionInput =
  | { kind: "music"; projectId: string; providerId: string; modelId: string; prompt: string }
  | { kind: "visual"; projectId: string; shotId: string; forceRefresh?: boolean; observationOnly?: boolean }
  | {
      kind: "translation";
      projectId: string;
      episodeId: string;
      targetLang: string;
      glossary?: Record<string, string>;
      shotIds?: string[];
      cueIds?: string[];
    };

export type AuxiliaryActionPreview = {
  approvalId: string;
  kind: AuxiliaryActionInput["kind"];
  provider: string;
  modelId: string;
  endpoint: string;
  content: string;
  media: string;
  billingSource?: "membership" | "api";
  quotedCents: number;
  costNote: string;
  expiresAt: number;
};

export type PrepareAuxiliaryActionResult =
  | { ok: true; preview: AuxiliaryActionPreview }
  | { ok: false; message: string };
