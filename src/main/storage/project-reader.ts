import {
  computeEpisodeScriptDigest,
  LEGACY_SCRIPT_MISMATCH_DIGEST,
} from "../../shared/script-sync";
import {
  PreservedNativeAudioSchema,
  type Asset,
  type AssetKind,
  type Episode,
  type Job,
  type Project,
  type ProjectWorkspace,
  type Scene,
  type Shot,
  type Take,
  type TakeKind,
} from "../../shared/types/domain";
import {
  SceneSpatialWorldSchema,
  ShotSpatialBlockingSchema,
} from "../../shared/types/spatial-stage";
import {
  listDeliveryRecords,
  listSignedOffEpisodeDigests,
} from "../media/delivery-journal";
import { parseTakeMetaFields, reconcileReadShotSeamAndSheet } from "./shot-seam-storage";
import { computeScriptSha256 } from "../skills/proposal-snapshot";
import type { SqliteDriver } from "./sqlite-driver";
import { parseAssetV3Fields, parseShotV3Fields } from "./v3-row-parsers";
import { loadLatestVisualSpecs, parseTakeVisualSpec } from "./visual-spec-store";

export function rowToShot(r: Record<string, unknown>): Shot {
  let sourceSpan: Shot["sourceSpan"] = null;
  if (r.source_span_json) {
    try {
      const parsed = JSON.parse(String(r.source_span_json)) as Shot["sourceSpan"];
      if (parsed && typeof parsed.paragraphStart === "number") sourceSpan = parsed;
    } catch {
      sourceSpan = null;
    }
  }
  const rawSpeakerStatus = String(r.speaker_status ?? "none");
  const speakerStatus: Shot["speakerStatus"] =
    rawSpeakerStatus === "confirmed" || rawSpeakerStatus === "unconfirmed" ? rawSpeakerStatus : "none";
  const rawPlanMode = String(r.video_plan_mode ?? "paid_video");
  const videoPlanMode: Shot["videoPlanMode"] =
    rawPlanMode === "still_motion" || rawPlanMode === "skip" ? rawPlanMode : "paid_video";
  const rawGenMode = String(r.video_gen_mode ?? "first_frame");
  const videoGenMode: Shot["videoGenMode"] =
    rawGenMode === "first_last" || rawGenMode === "multimodal_ref" ? rawGenMode : "first_frame";
  const rawSeamType = String(r.seam_transition_type ?? "cut");
  const seamTransitionType: Shot["seamTransitionType"] =
    rawSeamType === "tail_match" || rawSeamType === "dissolve" || rawSeamType === "dip_to_black" ? rawSeamType : "cut";
  const rawSfx = String(r.seam_sfx_type ?? "none");
  const seamSfxType: Shot["seamSfxType"] =
    rawSfx === "whoosh" || rawSfx === "hit" || rawSfx === "riser" || rawSfx === "chime" ? rawSfx : "none";

  let performanceSheet: Shot["performanceSheet"] = null;
  if (r.performance_sheet_json) {
    try {
      performanceSheet = JSON.parse(String(r.performance_sheet_json)) as Shot["performanceSheet"];
    } catch {
      performanceSheet = null;
    }
  }
  let actionSfxCues: Shot["actionSfxCues"] = [];
  if (r.action_sfx_json) {
    try {
      const parsed = JSON.parse(String(r.action_sfx_json)) as unknown;
      if (Array.isArray(parsed)) actionSfxCues = parsed as Shot["actionSfxCues"];
    } catch {
      actionSfxCues = [];
    }
  }
  let overlayCard: Shot["overlayCard"] = null;
  if (r.overlay_card_json) {
    try {
      const parsed = JSON.parse(String(r.overlay_card_json)) as Shot["overlayCard"];
      if (parsed && typeof parsed.title === "string") overlayCard = parsed;
    } catch {
      overlayCard = null;
    }
  }
  const rawRate = Number(r.playback_rate ?? 1);
  const playbackRate = Number(Math.max(0.5, Math.min(2, Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1)).toFixed(2));
  const rawFreeze = Number(r.freeze_tail_sec ?? 0);
  const freezeTailSec = Number(Math.max(0, Math.min(3, Number.isFinite(rawFreeze) ? rawFreeze : 0)).toFixed(2));
  const rawImpact = String(r.impact_fx ?? "none");
  const impactFx: Shot["impactFx"] =
    rawImpact === "shake_light" || rawImpact === "shake_heavy" || rawImpact === "impact_flash" ? rawImpact : "none";
  const rawShotGrade = String(r.color_grade_preset ?? "inherit");
  const colorGradePreset: Shot["colorGradePreset"] =
    rawShotGrade === "none" ||
    rawShotGrade === "noir_suspense" ||
    rawShotGrade === "warm_ancient" ||
    rawShotGrade === "cyber_neon" ||
    rawShotGrade === "vintage_film" ||
    rawShotGrade === "bw_flashback"
      ? rawShotGrade
      : "inherit";
  let reframe: Shot["reframe"] = null;
  if (r.reframe_json) {
    try {
      const parsed = JSON.parse(String(r.reframe_json)) as Shot["reframe"];
      if (parsed && typeof parsed.zoom === "number") {
        reframe = {
          zoom: Number(Math.max(1, Math.min(2.5, parsed.zoom)).toFixed(2)),
          panX: Number(Math.max(-1, Math.min(1, parsed.panX ?? 0)).toFixed(2)),
          panY: Number(Math.max(-1, Math.min(1, parsed.panY ?? 0)).toFixed(2)),
        };
      }
    } catch {
      reframe = null;
    }
  }
  let dialogueCues: Shot["dialogueCues"] = [];
  if (r.dialogue_cues_json) {
    try {
      const parsed = JSON.parse(String(r.dialogue_cues_json)) as unknown;
      if (Array.isArray(parsed)) {
        dialogueCues = parsed.filter(
          (c): c is NonNullable<Shot["dialogueCues"]>[number] =>
            Boolean(c) &&
            typeof (c as { startSec?: unknown }).startSec === "number" &&
            typeof (c as { endSec?: unknown }).endSec === "number" &&
            typeof (c as { text?: unknown }).text === "string",
        );
      }
    } catch {
      dialogueCues = [];
    }
  }
  const rawSubAlign = String(r.subtitle_alignment_status ?? "aligned");
  const subtitleAlignmentStatus: Shot["subtitleAlignmentStatus"] =
    rawSubAlign === "needs_review" ? "needs_review" : "aligned";
  let preservedNativeAudio: Shot["preservedNativeAudio"] = null;
  if (r.preserved_native_audio_json) {
    try {
      const parsed = PreservedNativeAudioSchema.safeParse(JSON.parse(String(r.preserved_native_audio_json)));
      if (parsed.success) preservedNativeAudio = parsed.data;
    } catch {
      preservedNativeAudio = null;
    }
  }

  let spatialBlocking: Shot["spatialBlocking"] = null;
  if (r.spatial_blocking_json) {
    try {
      const parsed = ShotSpatialBlockingSchema.safeParse(JSON.parse(String(r.spatial_blocking_json)));
      if (parsed.success) spatialBlocking = parsed.data;
    } catch {
      spatialBlocking = null;
    }
  }

  return {
    id: String(r.id),
    sceneId: String(r.scene_id),
    episodeId: String(r.episode_id),
    orderIndex: Number(r.order_index),
    title: String(r.title),
    scale: (r.scale as Shot["scale"]) || "中景",
    cameraMove: (r.camera_move as Shot["cameraMove"]) || "固定",
    durationSec: Number(r.duration_sec ?? 3),
    trimInSec: Number(r.trim_in_sec ?? 0),
    trimOutSec: Number(r.trim_out_sec ?? 0),
    speechOffsetSec: Number(Math.max(0, Number(r.speech_offset_sec ?? 0) || 0).toFixed(3)),
    speechTrimEndSec:
      r.speech_trim_end_sec === null || r.speech_trim_end_sec === undefined
        ? null
        : Number(Math.max(0, Number(r.speech_trim_end_sec) || 0).toFixed(3)),
    visualPrompt: String(r.visual_prompt ?? ""),
    negativePrompt: String(r.negative_prompt ?? ""),
    dialogue: String(r.dialogue ?? ""),
    speechStyle: String(r.speech_style ?? ""),
    speaker: String(r.speaker ?? ""),
    speakerAssetId: r.speaker_asset_id ? String(r.speaker_asset_id) : null,
    speakerStatus,
    subtitle: String(r.subtitle ?? ""),
    dialogueCues,
    subtitleAlignmentStatus,
    sourceSpan,
    sourceAnchor: r.source_anchor ? String(r.source_anchor) : null,
    keyBeat: Number(r.key_beat ?? 0) === 1,
    keyBeatReason: String(r.key_beat_reason ?? ""),
    videoPlanMode,
    videoGenMode,
    endFrameMediaPath: r.end_frame_media_path ? String(r.end_frame_media_path) : null,
    referenceVideoPath: r.reference_video_path ? String(r.reference_video_path) : null,
    nativeAudioEnabled: r.native_audio_enabled === undefined ? true : Number(r.native_audio_enabled) === 1,
    preservedNativeAudio,
    seamTransitionType,
    seamTransitionSec: Number(r.seam_transition_sec ?? 0.4),
    audioJcutSec: Number(r.audio_jcut_sec ?? 0),
    seamSfxType,
    seamSfxVolumeDb: Number(r.seam_sfx_volume_db ?? -10),
    actionSfxCues,
    overlayCard,
    playbackRate,
    freezeTailSec,
    impactFx,
    colorGradePreset,
    reframe,
    ...reconcileReadShotSeamAndSheet(r, performanceSheet),
    spatialBlocking,
    characterAssetIds: JSON.parse(String(r.character_asset_ids_json ?? "[]")),
    propAssetIds: JSON.parse(String(r.prop_asset_ids_json ?? "[]")),
    requiredRefAssetIds: JSON.parse(String(r.required_ref_asset_ids_json ?? "[]")),
    selectedImageTakeId: r.selected_image_take_id ? String(r.selected_image_take_id) : null,
    selectedVideoTakeId: r.selected_video_take_id ? String(r.selected_video_take_id) : null,
    selectedSpeechTakeId: r.selected_speech_take_id ? String(r.selected_speech_take_id) : null,
    updatedAt: String(r.updated_at),
    ...parseShotV3Fields(r),
  };
}

export function readShotByIdFromDb(db: SqliteDriver, shotId: string): Shot | null {
  const row = db.get<Record<string, unknown>>(`SELECT * FROM shots WHERE id = ?`, shotId);
  return row ? rowToShot(row) : null;
}

function resolveLatestAppliedScriptShaMap(db: SqliteDriver): Map<string, string> {
  const map = new Map<string, string>();
  const hasTable = Boolean(
    db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'applied_director_proposals'`,
    ),
  );
  if (!hasTable) return map;
  const rows = db.all<{ episode_id: string; script_sha256: string }>(
    `SELECT episode_id, script_sha256 FROM applied_director_proposals ORDER BY applied_at ASC, rowid ASC`,
  );
  for (const row of rows) {
    map.set(String(row.episode_id), String(row.script_sha256));
  }
  return map;
}

function rowToEpisode(
  r: Record<string, unknown>,
  latestAppliedShaByEpisode: ReadonlyMap<string, string>,
): Episode {
  let bgmCues: Episode["bgmCues"] = [];
  try {
    const parsed = JSON.parse(String(r.bgm_cues_json ?? "[]")) as unknown;
    if (Array.isArray(parsed)) bgmCues = parsed as Episode["bgmCues"];
  } catch {
    bgmCues = [];
  }
  const rawAmb = String(r.ambience_preset ?? "none");
  const ambiencePreset: Episode["ambiencePreset"] =
    rawAmb === "rain_night" ||
    rawAmb === "night_wind" ||
    rawAmb === "ancient_street" ||
    rawAmb === "indoor_room" ||
    rawAmb === "tension_drone"
      ? rawAmb
      : "none";
  const rawGrade = String(r.color_grade_preset ?? "none");
  const colorGradePreset: Episode["colorGradePreset"] =
    rawGrade === "noir_suspense" ||
    rawGrade === "warm_ancient" ||
    rawGrade === "cyber_neon" ||
    rawGrade === "vintage_film" ||
    rawGrade === "bw_flashback"
      ? rawGrade
      : "none";
  let subtitleCues: NonNullable<Episode["subtitleCues"]> = [];
  if (r.subtitle_cues_json) {
    try {
      const parsed = JSON.parse(String(r.subtitle_cues_json)) as unknown;
      if (Array.isArray(parsed)) {
        subtitleCues = parsed.filter(
          (c): c is NonNullable<Episode["subtitleCues"]>[number] =>
            Boolean(c) &&
            typeof (c as { id?: unknown }).id === "string" &&
            typeof (c as { startSec?: unknown }).startSec === "number" &&
            typeof (c as { endSec?: unknown }).endSec === "number" &&
            typeof (c as { text?: unknown }).text === "string",
        );
      }
    } catch {
      subtitleCues = [];
    }
  }
  const id = String(r.id);
  const scriptText = String(r.script_text ?? "");
  let appliedScriptDigest: string | null = r.applied_script_digest ? String(r.applied_script_digest) : null;
  if (!appliedScriptDigest) {
    const legacySha = latestAppliedShaByEpisode.get(id);
    if (legacySha) {
      appliedScriptDigest =
        computeScriptSha256(scriptText) === legacySha
          ? computeEpisodeScriptDigest(scriptText)
          : LEGACY_SCRIPT_MISMATCH_DIGEST;
    }
  }
  return {
    id,
    projectId: String(r.project_id),
    orderIndex: Number(r.order_index),
    title: String(r.title),
    scriptText,
    contentMode: r.content_mode === "idea" || r.content_mode === "script" ? r.content_mode : "legacy",
    adaptationSourceText: r.adaptation_source_text == null ? null : String(r.adaptation_source_text),
    appliedScriptDigest,
    sourceAnchors: JSON.parse(String(r.source_anchors_json ?? "[]")),
    bgmCues,
    ambiencePreset,
    ambienceVolumeDb: Number(r.ambience_volume_db ?? -26),
    colorGradePreset,
    subtitleCues,
    ...(r.subtitle_cut_digest ? { subtitleCutDigest: String(r.subtitle_cut_digest) } : {}),
    updatedAt: String(r.updated_at),
  };
}

export function readEpisodeByIdFromDb(db: SqliteDriver, episodeId: string): Episode | null {
  const row = db.get<Record<string, unknown>>(`SELECT * FROM episodes WHERE id = ?`, episodeId);
  if (!row) return null;
  return rowToEpisode(row, resolveLatestAppliedScriptShaMap(db));
}

export function readWorkspaceFromDb(
  db: SqliteDriver,
  projectId: string,
  dirPath: string,
): ProjectWorkspace {
  const p = db.get<Record<string, unknown>>(`SELECT * FROM projects WHERE id = ?`, projectId);
  if (!p) throw new Error("作品数据库缺少主记录");

  const project: Project = {
    id: String(p.id),
    name: String(p.name),
    aspectRatio: p.aspect_ratio === "9:16" ? "9:16" : "16:9",
    stylePreset: String(p.style_preset ?? ""),
    coverAssetPath: p.cover_asset_path ? String(p.cover_asset_path) : null,
    subtitleStyle: (p.subtitle_style as Project["subtitleStyle"]) || "white",
    loudnessNormalize: Number(p.loudness_normalize) === 1,
    bgmAssetId: p.bgm_asset_id ? String(p.bgm_asset_id) : null,
    bgmVolumeDb: Number(p.bgm_volume_db ?? -14),
    createdAt: String(p.created_at),
    updatedAt: String(p.updated_at),
  };

  const latestAppliedShaByEpisode = resolveLatestAppliedScriptShaMap(db);
  const episodes: Episode[] = db
    .all<Record<string, unknown>>(`SELECT * FROM episodes ORDER BY order_index ASC`)
    .map((r) => rowToEpisode(r, latestAppliedShaByEpisode));

  const assets: Asset[] = db
    .all<Record<string, unknown>>(`SELECT * FROM assets ORDER BY updated_at DESC`)
    .map((r) => {
      const mediaPath = r.media_path ? String(r.media_path) : null;
      let parsedCandidates: string[] = [];
      try {
        const arr = JSON.parse(String(r.candidate_paths_json ?? "[]")) as unknown;
        if (Array.isArray(arr)) {
          parsedCandidates = arr.filter((v): v is string => typeof v === "string" && v.length > 0);
        }
      } catch {
        parsedCandidates = [];
      }
      if (mediaPath && !parsedCandidates.includes(mediaPath)) {
        parsedCandidates = [mediaPath, ...parsedCandidates];
      }
      let spatialWorld: Asset["spatialWorld"] = null;
      if (r.spatial_world_json) {
        try {
          const parsed = SceneSpatialWorldSchema.safeParse(JSON.parse(String(r.spatial_world_json)));
          if (parsed.success) spatialWorld = parsed.data;
        } catch {
          spatialWorld = null;
        }
      }
      return {
        id: String(r.id),
        projectId: String(r.project_id),
        kind: r.kind as AssetKind,
        name: String(r.name),
        description: String(r.description ?? ""),
        lightingNotes: String(r.lighting_notes ?? ""),
        spatialWorld,
        mediaPath,
        mediaSha256: r.media_sha256 ? String(r.media_sha256) : null,
        candidatePaths: parsedCandidates,
        lockedRef: Number(r.locked_ref) === 1,
        voiceId: r.voice_id ? String(r.voice_id) : null,
        updatedAt: String(r.updated_at),
        ...parseAssetV3Fields(r),
      };
    });

  const scenes: Scene[] = db
    .all<Record<string, unknown>>(`SELECT * FROM scenes ORDER BY order_index ASC`)
    .map((r) => {
      let sceneReferenceAssetIds: string[] | undefined;
      if (r.scene_ref_asset_ids_json) {
        try {
          const parsed = JSON.parse(String(r.scene_ref_asset_ids_json)) as unknown;
          if (Array.isArray(parsed)) {
            sceneReferenceAssetIds = parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
          }
        } catch {
          sceneReferenceAssetIds = undefined;
        }
      }
      return {
        id: String(r.id),
        episodeId: String(r.episode_id),
        orderIndex: Number(r.order_index),
        title: String(r.title),
        locationAssetId: r.location_asset_id ? String(r.location_asset_id) : null,
        locationZoneId: r.location_zone_id ? String(r.location_zone_id) : null,
        locationZoneLabel: r.location_zone_label ? String(r.location_zone_label) : undefined,
        ...(sceneReferenceAssetIds ? { sceneReferenceAssetIds } : {}),
        summary: String(r.summary ?? ""),
        paragraphStart: Number(r.paragraph_start ?? 0),
        paragraphEnd: Number(r.paragraph_end ?? 0),
        sourceAnchor: r.source_anchor ? String(r.source_anchor) : null,
      };
    });

  const shots: Shot[] = db
    .all<Record<string, unknown>>(`SELECT shots.* FROM shots JOIN episodes ON episodes.id = shots.episode_id ORDER BY episodes.order_index ASC, shots.order_index ASC, shots.id ASC`)
    .map(rowToShot);

  const takes: Take[] = db
    .all<Record<string, unknown>>(`SELECT * FROM takes ORDER BY version_number ASC`)
    .map((r) => ({
      id: String(r.id),
      shotId: String(r.shot_id),
      kind: r.kind as TakeKind,
      versionNumber: Number(r.version_number),
      mediaPath: String(r.media_path),
      visualSpecSnapshot: parseTakeVisualSpec(r.visual_spec_snapshot_json),
      mediaSha256: r.media_sha256 ? String(r.media_sha256) : null,
      promptSnapshot: String(r.prompt_snapshot ?? ""),
      providerInfo: String(r.provider_info ?? ""),
      isSelected: Number(r.is_selected) === 1,
      durationSec: r.duration_sec === null ? null : Number(r.duration_sec),
      ...parseTakeMetaFields(r),
      createdAt: String(r.created_at),
    }));

  const jobs: Job[] = db
    .all<Record<string, unknown>>(`SELECT * FROM jobs ORDER BY created_at DESC LIMIT 100`)
    .map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      shotId: r.shot_id ? String(r.shot_id) : null,
      kind: r.kind as Job["kind"],
      status: r.status as Job["status"],
      idempotencyKey: String(r.idempotency_key),
      inputSha256: String(r.input_sha256),
      providerSnapshot: String(r.provider_snapshot ?? ""),
      remoteTaskId: r.remote_task_id ? String(r.remote_task_id) : null,
      summaryText: String(r.summary_text ?? ""),
      errorMessage: r.error_message ? String(r.error_message) : null,
      progress: Number(r.progress ?? 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));

  let deliveryRecords: ProjectWorkspace["deliveryRecords"] = [];
  const hasDeliveryTable = Boolean(
    db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'export_delivery_records'`,
    ),
  );
  if (hasDeliveryTable) {
    deliveryRecords = listDeliveryRecords(db, projectId).map((rec) => ({
      id: rec.id,
      projectId: rec.projectId,
      episodeId: rec.episodeId,
      snapshotDigest: rec.snapshotDigest,
      exportMode: rec.exportMode,
      status: rec.status,
      outputPath: rec.outputPath,
      outputSha256: rec.outputSha256,
      contentQcOk: Boolean(rec.contentQc?.ok),
      techQcOk: Boolean(rec.techQc?.ok),
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    }));
  }

  const signedOffEpisodeDigests = listSignedOffEpisodeDigests(db);
  const hasApprovalTable = Boolean(db.get(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dialogue_adaptation_approvals'`));
  const dialogueAdaptationApprovals = Object.fromEntries((hasApprovalTable ? db.all<{ shot_id: string; input_digest: string }>(
    `SELECT shot_id, input_digest FROM dialogue_adaptation_approvals`,
  ) : []).map((row) => [row.shot_id, row.input_digest]));
  const hasFirstFrameReviews = Boolean(db.get(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'first_frame_critical_reviews'`));
  const firstFrameCriticalReviews = Object.fromEntries((hasFirstFrameReviews ? db.all<{ shot_id: string; input_digest: string }>(
    `SELECT shot_id, input_digest FROM first_frame_critical_reviews`,
  ) : []).map((row) => [row.shot_id, row.input_digest]));
  const hasMotionReviews = Boolean(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'shot_motion_reviews'"));
  const motionReviews = Object.fromEntries((hasMotionReviews ? db.all<{ shot_id: string; take_id: string; media_sha256: string; basis: string; source_motion: "unknown" | "still" | "moving"; primary_executor: "source" | "post"; overlay_approved: number; reviewed_at: string }>("SELECT * FROM shot_motion_reviews WHERE project_id = ?", projectId) : []).map(row => [row.shot_id, { takeId: row.take_id, mediaSha256: row.media_sha256, basis: row.basis, sourceMotion: row.source_motion, primary: row.primary_executor, overlayApproved: Boolean(row.overlay_approved), reviewedAt: row.reviewed_at }]));
  return { project, dirPath, episodes, assets, scenes, shots, takes, jobs, deliveryRecords, signedOffEpisodeDigests, dialogueAdaptationApprovals, firstFrameCriticalReviews, motionReviews, visualSpecs: loadLatestVisualSpecs(db, projectId) };
}
