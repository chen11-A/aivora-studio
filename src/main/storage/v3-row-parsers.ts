import { readShotSpecLipsync } from "../skills/stage-coordinator";
import { z } from "zod";
import {
  AssetVariantSchema,
  AssetVoiceProfileSchema,
  DialogueTurnSchema,
  ShotFrameCadenceSchema,
  ShotModelOverrideSchema,
  type AssetVariant,
  type AssetVoiceProfile,
  type DialogueTurn,
  type ShotFrameCadence,
  type ShotModelOverride,
} from "../../shared/types/v3-production";
import type { SqliteDriver } from "./sqlite-driver";

export function parseAssetV3Fields(row: Record<string, unknown>): {
  variants?: AssetVariant[];
  voiceProfile?: AssetVoiceProfile | null;
} {
  let variants: AssetVariant[] | undefined;
  if (row.variants_json) {
    try {
      const parsed = z.array(AssetVariantSchema).safeParse(JSON.parse(String(row.variants_json)));
      if (parsed.success && parsed.data.length > 0) variants = parsed.data;
    } catch {
      variants = undefined;
    }
  }
  let voiceProfile: AssetVoiceProfile | null | undefined;
  if (row.voice_profile_json) {
    try {
      const parsed = AssetVoiceProfileSchema.safeParse(JSON.parse(String(row.voice_profile_json)));
      if (parsed.success) voiceProfile = parsed.data;
    } catch {
      voiceProfile = undefined;
    }
  }
  return {
    ...(variants ? { variants } : {}),
    ...(voiceProfile !== undefined ? { voiceProfile } : {}),
  };
}

export function parseShotV3Fields(row: Record<string, unknown>): {
  dialogueTurns?: DialogueTurn[];
  assetVariantMap?: Record<string, string>;
  modelOverride?: ShotModelOverride | null;
  locked?: boolean;
  frameCadence?: ShotFrameCadence;
  lipsyncRequired?: boolean;
  visibleTextConstraint?: string;
} {
  let dialogueTurns: DialogueTurn[] | undefined;
  if (row.dialogue_turns_json) {
    try {
      const parsed = z.array(DialogueTurnSchema).safeParse(JSON.parse(String(row.dialogue_turns_json)));
      if (parsed.success && parsed.data.length > 0) dialogueTurns = parsed.data;
    } catch {
      dialogueTurns = undefined;
    }
  }
  let assetVariantMap: Record<string, string> | undefined;
  if (row.asset_variant_map_json) {
    try {
      const parsed = z.record(z.string(), z.string()).safeParse(JSON.parse(String(row.asset_variant_map_json)));
      if (parsed.success && Object.keys(parsed.data).length > 0) assetVariantMap = parsed.data;
    } catch {
      assetVariantMap = undefined;
    }
  }
  let modelOverride: ShotModelOverride | null | undefined;
  if (row.model_override_json) {
    try {
      const parsed = ShotModelOverrideSchema.safeParse(JSON.parse(String(row.model_override_json)));
      if (parsed.success) modelOverride = parsed.data;
    } catch {
      modelOverride = undefined;
    }
  }
  const parsedCadence = row.frame_cadence ? ShotFrameCadenceSchema.safeParse(String(row.frame_cadence)) : null;
  const visibleText = typeof row.visible_text_constraint === "string" && row.visible_text_constraint.trim()
    ? row.visible_text_constraint.trim()
    : undefined;
  return {
    ...(dialogueTurns ? { dialogueTurns } : {}),
    ...(assetVariantMap ? { assetVariantMap } : {}),
    ...(modelOverride !== undefined ? { modelOverride } : {}),
    ...(Number(row.locked ?? 0) === 1 ? { locked: true } : {}),
    ...(parsedCadence?.success ? { frameCadence: parsedCadence.data } : {}),
    ...(readShotSpecLipsync(String(row.shot_spec_json ?? "")) ? { lipsyncRequired: true } : {}),
    ...(visibleText ? { visibleTextConstraint: visibleText } : {}),
  };
}

export function sanitizeV3AssetRelPath(val: string | null | undefined): string | null {
  if (!val) return null;
  const norm = val.trim().replaceAll("\\", "/");
  if (!norm.startsWith("assets/") || norm.includes("..") || /^[a-zA-Z]:/.test(norm)) {
    throw new Error("素材路径必须位于当前工程 assets/ 目录内");
  }
  return norm;
}

export function persistAssetV3FieldsInDb(
  db: SqliteDriver,
  assetId: string,
  patch: { variants?: AssetVariant[]; voiceProfile?: AssetVoiceProfile | null },
): void {
  if (patch.variants !== undefined) {
    const cleanVariants = patch.variants.map((v) => ({
      ...v,
      mediaPath: sanitizeV3AssetRelPath(v.mediaPath),
    }));
    db.run(
      `UPDATE assets SET variants_json = ? WHERE id = ?`,
      JSON.stringify(cleanVariants),
      assetId,
    );
  }
  if (patch.voiceProfile !== undefined) {
    const cleanProfile = patch.voiceProfile
      ? {
          ...patch.voiceProfile,
          refAudioPath: sanitizeV3AssetRelPath(patch.voiceProfile.refAudioPath),
        }
      : null;
    db.run(
      `UPDATE assets SET voice_profile_json = ? WHERE id = ?`,
      cleanProfile ? JSON.stringify(cleanProfile) : null,
      assetId,
    );
  }
}

export function persistShotV3FieldsInDb(
  db: SqliteDriver,
  shotId: string,
  patch: {
    dialogueTurns?: DialogueTurn[];
    assetVariantMap?: Record<string, string>;
    modelOverride?: ShotModelOverride | null;
    continuityPlanJson?: string | null;
    seamStateJson?: string | null;
    audioMode?: string | null;
    locked?: boolean;
    frameCadence?: ShotFrameCadence;
    visibleTextConstraint?: string;
  },
): void {
  if (patch.dialogueTurns !== undefined) {
    db.run(
      `UPDATE shots SET dialogue_turns_json = ? WHERE id = ?`,
      patch.dialogueTurns.length > 0 ? JSON.stringify(patch.dialogueTurns) : null,
      shotId,
    );
  }
  if (patch.assetVariantMap !== undefined) {
    db.run(
      `UPDATE shots SET asset_variant_map_json = ? WHERE id = ?`,
      Object.keys(patch.assetVariantMap).length > 0 ? JSON.stringify(patch.assetVariantMap) : null,
      shotId,
    );
  }
  if (patch.modelOverride !== undefined) {
    db.run(
      `UPDATE shots SET model_override_json = ? WHERE id = ?`,
      patch.modelOverride ? JSON.stringify(patch.modelOverride) : null,
      shotId,
    );
  }
  if (
    patch.continuityPlanJson !== undefined ||
    patch.seamStateJson !== undefined ||
    patch.audioMode !== undefined
  ) {
    db.run(
      `UPDATE shots SET continuity_plan_json = ?, seam_state_json = ?, audio_mode = ? WHERE id = ?`,
      patch.continuityPlanJson ?? null,
      patch.seamStateJson ?? null,
      patch.audioMode ?? null,
      shotId,
    );
  }
  if (patch.locked !== undefined) {
    db.run(`UPDATE shots SET locked = ? WHERE id = ?`, patch.locked ? 1 : 0, shotId);
  }
  if (patch.frameCadence !== undefined) {
    db.run(`UPDATE shots SET frame_cadence = ? WHERE id = ?`, patch.frameCadence === "native" ? null : patch.frameCadence, shotId);
  }
  if (patch.visibleTextConstraint !== undefined) {
    const clean = patch.visibleTextConstraint.trim();
    db.run(`UPDATE shots SET visible_text_constraint = ? WHERE id = ?`, clean || null, shotId);
  }
}

