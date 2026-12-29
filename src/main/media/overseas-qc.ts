import {
  isSvgPlaceholderPath,
  resolveActiveVisualTake,
  resolveEffectiveSpeechTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import { hasUnresolvedSeamIssue } from "../../shared/seam-continuity-audit";
import type { EpisodeQcReport, QcCheckItem } from "../../shared/types/jianying-roundtrip";
import { ProjectExportOptionsSchema, type ProjectExportOptions } from "../../shared/types/project-export-options";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { SqliteDriver } from "../storage/sqlite-driver";
import { wrapSubtitleText } from "./subtitles";

const MAX_CJK_CHARS_PER_SEC = 8.5;

function readExportOptionsSafely(db: SqliteDriver, projectId: string): ProjectExportOptions {
  try {
    const row = db.get<{ options_json: string }>(
      `SELECT options_json FROM project_export_options WHERE project_id = ?`,
      projectId,
    );
    return ProjectExportOptionsSchema.parse(row ? JSON.parse(row.options_json) : {});
  } catch {
    return ProjectExportOptionsSchema.parse({});
  }
}

function resolveEffectiveColorPreset(
  shotPreset: string | undefined,
  episodePreset: string | undefined,
): string {
  if (!shotPreset || shotPreset === "inherit") return episodePreset ?? "none";
  return shotPreset;
}

/**
 * Deterministic 0-token local pre-delivery & overseas compliance QC.
 * Audits:
 * 1. Shot continuity gaps & unresolved seams
 * 2. Portrait/landscape safe-zone overflow & missing subtitle protection
 * 3. Audio/lip-sync duration deviation
 * 4. Luminance/color-grade jump & photosensitive flash risk
 * 5. Loudness normalization & audio headroom settings
 * 6. Project AIGC compliance labeling options
 */
export function runEpisodeOverseasQc(params: {
  db: SqliteDriver;
  projectDir: string;
  projectId: string;
  episodeId: string;
}): EpisodeQcReport {
  const { db, projectDir, projectId, episodeId } = params;
  const workspace = readWorkspaceFromDb(db, projectId, projectDir);
  const episode = workspace.episodes.find((e) => e.id === episodeId);
  if (!episode) {
    throw new Error("分集不存在");
  }

  const orderedShots = workspace.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const items: QcCheckItem[] = [];
  const isPortrait = workspace.project.aspectRatio === "9:16";
  const maxSafeLineChars = isPortrait ? 14 : 22;

  let continuityIssues = 0;
  let safeZoneIssues = 0;
  let lipSyncIssues = 0;
  let luminanceIssues = 0;

  let cursorSec = 0;
  const epCues = episode.subtitleCues ?? [];

  for (let i = 0; i < orderedShots.length; i += 1) {
    const shot = orderedShots[i]!;
    const prevShot = i > 0 ? orderedShots[i - 1] : undefined;
    const win = resolveShotTrimWindow(shot);
    const shotStartSec = cursorSec;
    const shotEndSec = shotStartSec + win.effectiveDurationSec;

    // 1. Continuity check
    const visualTake = resolveActiveVisualTake(shot, workspace.takes);
    if (hasUnresolvedSeamIssue(prevShot, shot)) {
      continuityIssues += 1;
      items.push({
        code: "CONTINUITY_UNRESOLVED_SEAM",
        category: "continuity",
        severity: "fail",
        shotId: shot.id,
        shotTitle: shot.title,
        summary: `「${shot.title}」与上一镜接缝仍标记为待修复穿帮`,
        detail: "请先在剪辑/接缝修复面板完成补拍或确认接缝状态。",
      });
    }
    if (!visualTake) {
      if (shot.videoPlanMode !== "skip") {
        continuityIssues += 1;
        items.push({
          code: "CONTINUITY_MISSING_VISUAL",
          category: "continuity",
          severity: "fail",
          shotId: shot.id,
          shotTitle: shot.title,
          summary: `「${shot.title}」缺少已选定画面素材，存在成片断档缺口`,
          detail: "请为该镜头选定视频或静帧素材版本。",
        });
      }
    } else if (isSvgPlaceholderPath(visualTake.mediaPath)) {
      continuityIssues += 1;
      items.push({
        code: "CONTINUITY_PLACEHOLDER_VISUAL",
        category: "continuity",
        severity: "fail",
        shotId: shot.id,
        shotTitle: shot.title,
        summary: `「${shot.title}」仍在使用占位图卡，不可用于正式出海成片`,
        detail: "请替换为真实生成的视频或高清画面。",
      });
    } else if (
      i > 0 &&
      (prevShot?.seamTransitionType === "tail_match" || prevShot?.seamTransitionType === "dissolve") &&
      shot.seamState?.seamVisualReview?.status !== "verified"
    ) {
      continuityIssues += 1;
      items.push({
        code: "CONTINUITY_SEAM_UNREVIEWED",
        category: "continuity",
        severity: "warning",
        shotId: shot.id,
        shotTitle: shot.title,
        summary: `「${shot.title}」前序衔接（${prevShot.seamTransitionType}）尚未人工复核确认`,
        detail: "建议在出片前通过接缝对比预览确认过渡自然度。",
      });
    }

    // 2. Portrait / landscape safe-zone & subtitle protection check
    const hasCoveringEpCue = epCues.some(
      (c) => c.endSec > shotStartSec + 0.05 && c.startSec < shotEndSec - 0.05 && c.text.trim().length > 0,
    );
    const subText = (shot.subtitle || "").trim();
    const dialogueText = (shot.dialogue || "").trim();

    if (dialogueText.length > 0 && subText.length === 0 && !hasCoveringEpCue) {
      safeZoneIssues += 1;
      items.push({
        code: "SAFE_ZONE_NO_SUBTITLE_PROTECTION",
        category: "safe_zone",
        severity: "warning",
        shotId: shot.id,
        shotTitle: shot.title,
        summary: `「${shot.title}」存在对白但缺少字幕保护（出海多语/静音刷屏易流失）`,
        detail: "建议补充镜头字幕或整集 SRT 字幕轨。",
      });
    }

    if (subText.length > 0 && epCues.length === 0) {
      const wrapped = wrapSubtitleText(subText, maxSafeLineChars);
      if (wrapped.length > 2) {
        safeZoneIssues += 1;
        items.push({
          code: "SAFE_ZONE_SUBTITLE_OVERFLOW",
          category: "safe_zone",
          severity: "warning",
          shotId: shot.id,
          shotTitle: shot.title,
          summary: `「${shot.title}」字幕在 ${workspace.project.aspectRatio} 画幅下折行达 ${wrapped.length} 行，存在安全区越界风险`,
          detail: `${isPortrait ? "竖屏 9:16 底部及右侧交互栏遮挡区较大，" : ""}建议单条字幕控制在 ${maxSafeLineChars * 2} 字以内并拆分短句。`,
        });
      }
      const cjkCount = subText.replace(/\s+/g, "").length;
      const cps = cjkCount / Math.max(0.5, win.effectiveDurationSec);
      if (cps > MAX_CJK_CHARS_PER_SEC) {
        safeZoneIssues += 1;
        items.push({
          code: "SAFE_ZONE_SUBTITLE_TOO_FAST",
          category: "safe_zone",
          severity: "warning",
          shotId: shot.id,
          shotTitle: shot.title,
          summary: `「${shot.title}」字幕语速过快（${cps.toFixed(1)} 字/秒），海外观众阅读困难`,
          detail: "建议适当延长镜头时长或精简台词文案。",
        });
      }
    }

    if (isPortrait && shot.overlayCard && (subText.length > 0 || hasCoveringEpCue)) {
      safeZoneIssues += 1;
      items.push({
        code: "SAFE_ZONE_PORTRAIT_OVERLAY_CONFLICT",
        category: "safe_zone",
        severity: "warning",
        shotId: shot.id,
        shotTitle: shot.title,
        summary: `「${shot.title}」竖屏 9:16 同时存在花字卡片与字幕，需核对安全区遮挡`,
        detail: "建议确认花字位于顶部/中上部安全区，避免与底部字幕及平台 UI 重叠。",
      });
    }

    // 3. Lip-sync & audio duration deviation check
    const speechRes = resolveEffectiveSpeechTake(shot, workspace.takes, workspace.assets);
    const speechTake = speechRes.take ?? speechRes.rawSelectedTake;
    const speechOffsetSec = Math.max(0, shot.speechOffsetSec ?? 0);
    if (speechRes.status.state === "stale") {
      lipSyncIssues += 1;
      items.push({
        code: "LIP_SYNC_STALE_SPEECH",
        category: "lip_sync",
        severity: "warning",
        shotId: shot.id,
        shotTitle: shot.title,
        summary: `「${shot.title}」配音与当前台词不一致（${speechRes.status.label}）`,
        detail: "台词或声线已修改但尚未重新合成配音，口型与字幕将出现偏差。",
      });
    }
    if (speechTake?.durationSec) {
      const neededSec = speechOffsetSec + speechTake.durationSec;
      const overflowSec = neededSec - win.effectiveDurationSec;
      if (overflowSec > 0.5) {
        lipSyncIssues += 1;
        items.push({
          code: "LIP_SYNC_SPEECH_OVERFLOW",
          category: "lip_sync",
          severity: "fail",
          shotId: shot.id,
          shotTitle: shot.title,
          summary: `「${shot.title}」配音总长（${neededSec.toFixed(2)}s）超出镜头时长（${win.effectiveDurationSec.toFixed(2)}s）达 ${overflowSec.toFixed(2)}s`,
          detail: "音画与口型将严重截断错位，请延长镜头时长或裁剪/加速配音。",
        });
      } else if (overflowSec > 0.15) {
        lipSyncIssues += 1;
        items.push({
          code: "LIP_SYNC_SLIGHT_DRIFT",
          category: "lip_sync",
          severity: "warning",
          shotId: shot.id,
          shotTitle: shot.title,
          summary: `「${shot.title}」配音尾音略超出镜头边界（+${overflowSec.toFixed(2)}s）`,
          detail: "建议微调台词或增加 0.2~0.5s 尾帧缓冲。",
        });
      }
    }

    if (dialogueText.length > 0 && shot.speakerStatus === "unconfirmed") {
      lipSyncIssues += 1;
      items.push({
        code: "LIP_SYNC_UNCONFIRMED_SPEAKER",
        category: "lip_sync",
        severity: "warning",
        shotId: shot.id,
        shotTitle: shot.title,
        summary: `「${shot.title}」存在对白但说话人尚未确认`,
        detail: "未确认说话人可能导致口型归属与声线错乱。",
      });
    }

    if (shot.audioMode === "native_dialogue" && visualTake?.kind === "video" && visualTake.hasAudio === false) {
      lipSyncIssues += 1;
      items.push({
        code: "LIP_SYNC_NATIVE_AUDIO_MISSING",
        category: "lip_sync",
        severity: "fail",
        shotId: shot.id,
        shotTitle: shot.title,
        summary: `「${shot.title}」设为原声对白模式，但当前视频素材无有效音轨`,
        detail: "请切换为配音模式或更换带原生人声的视频版本。",
      });
    } else if (shot.audioMode === "tts_dub" && dialogueText.length > 0 && !speechTake) {
      lipSyncIssues += 1;
      items.push({
        code: "LIP_SYNC_MISSING_TTS_TAKE",
        category: "lip_sync",
        severity: "warning",
        shotId: shot.id,
        shotTitle: shot.title,
        summary: `「${shot.title}」设为 TTS 配音模式且有台词，但尚未生成或选定配音音轨`,
        detail: "请先合成配音再导出成片。",
      });
    }

    // 4. Luminance / color-grade jump & flash risk check
    if (prevShot) {
      const prevColor = resolveEffectiveColorPreset(prevShot.colorGradePreset, episode.colorGradePreset);
      const currColor = resolveEffectiveColorPreset(shot.colorGradePreset, episode.colorGradePreset);
      if (prevColor !== currColor && prevShot.seamTransitionType === "cut") {
        luminanceIssues += 1;
        items.push({
          code: "LUMINANCE_COLOR_PRESET_JUMP",
          category: "luminance",
          severity: "warning",
          shotId: shot.id,
          shotTitle: shot.title,
          summary: `「${prevShot.title}」→「${shot.title}」调色风格硬切突变（${prevColor} → ${currColor}）`,
          detail: "直接硬切可能产生明显的亮度与色温跳变，建议增加过渡或统一调色。",
        });
      }
    }
    if (shot.impactFx === "impact_flash") {
      luminanceIssues += 1;
      items.push({
        code: "LUMINANCE_PHOTOSENSITIVE_FLASH",
        category: "luminance",
        severity: "warning",
        shotId: shot.id,
        shotTitle: shot.title,
        summary: `「${shot.title}」启用了闪白冲击特效（impact_flash），需注意海外平台光敏与亮度跳变规范`,
        detail: "导出后建议复核帧间亮度变化筛查结果。",
      });
    }

    cursorSec = shotEndSec;
  }

  // Also check episode-level SRT cues for safe zone line length if present
  for (const cue of epCues) {
    const wrapped = wrapSubtitleText(cue.text, maxSafeLineChars);
    if (wrapped.length > 2) {
      safeZoneIssues += 1;
      items.push({
        code: "SAFE_ZONE_EPISODE_SRT_OVERFLOW",
        category: "safe_zone",
        severity: "warning",
        shotId: null,
        shotTitle: "整集字幕轨",
        summary: `整集字幕（${cue.startSec.toFixed(1)}s）在 ${workspace.project.aspectRatio} 画幅下折行达 ${wrapped.length} 行`,
        detail: "建议拆分为更短字幕条，防止越出安全区。",
      });
      break;
    }
  }

  if (continuityIssues === 0) {
    items.push({
      code: "CONTINUITY_OK",
      category: "continuity",
      severity: "pass",
      summary: `全集 ${orderedShots.length} 镜画面与接缝状态完整，未发现连贯性缺口`,
    });
  }
  if (safeZoneIssues === 0) {
    items.push({
      code: "SAFE_ZONE_OK",
      category: "safe_zone",
      severity: "pass",
      summary: `${workspace.project.aspectRatio} 画幅字幕安全区与阅读速度检查通过`,
    });
  }
  if (lipSyncIssues === 0) {
    items.push({
      code: "LIP_SYNC_OK",
      category: "lip_sync",
      severity: "pass",
      summary: "配音与镜头窗口时长匹配，未发现口型截断或说话人未确认风险",
    });
  }
  if (luminanceIssues === 0) {
    items.push({
      code: "LUMINANCE_OK",
      category: "luminance",
      severity: "pass",
      summary: "镜头间调色与特效配置无明显亮度跳变风险（成片帧差将在导出后进一步扫描）",
    });
  }

  // 5. Loudness & audio compliance check
  const exportOptions = readExportOptionsSafely(db, projectId);
  if (!workspace.project.loudnessNormalize) {
    items.push({
      code: "LOUDNESS_NORMALIZATION_DISABLED",
      category: "loudness",
      severity: "warning",
      summary: "未开启项目响度统一（-16 LUFS / -1 dBTP）",
      detail: "海外平台（YouTube / TikTok / Reels）对响度与真峰值要求严格，建议开启响度归一化。",
    });
  } else if (workspace.project.bgmVolumeDb > -6 || (episode.ambienceVolumeDb ?? -26) > -12) {
    items.push({
      code: "LOUDNESS_MASKING_RISK",
      category: "loudness",
      severity: "warning",
      summary: "背景音乐或环境底噪电平偏高，可能遮蔽人声对白或触发峰值超限",
      detail: "建议将配乐控制在 -12~-18 dB、环境底噪控制在 -20 dB 以下。",
    });
  } else {
    items.push({
      code: "LOUDNESS_OK",
      category: "loudness",
      severity: "pass",
      summary: "响度统一（-16 LUFS）与音轨电平配置合规",
    });
  }

  // 6. AIGC Compliance option check
  if (!exportOptions.aigcLabeling) {
    items.push({
      code: "COMPLIANCE_AIGC_LABEL_MISSING",
      category: "compliance",
      severity: "warning",
      summary: "未开启 AIGC 生成内容标识（出海及国内平台合规建议开启显式+隐式标识）",
      detail: "可在项目导出选项中启用「AIGC 合规标识」以自动写入元数据与角标。",
    });
  } else if (!exportOptions.aigcLabelText.trim()) {
    items.push({
      code: "COMPLIANCE_AIGC_TEXT_EMPTY",
      category: "compliance",
      severity: "warning",
      summary: "已开启 AIGC 标识但标识文案为空",
      detail: "请配置清晰的合规标识文案（例如「AI生成」）。",
    });
  } else {
    items.push({
      code: "COMPLIANCE_AIGC_OK",
      category: "compliance",
      severity: "pass",
      summary: `已启用 AIGC 合规标识（「${exportOptions.aigcLabelText.trim()}」）`,
    });
  }

  const passCount = items.filter((item) => item.severity === "pass").length;
  const warningCount = items.filter((item) => item.severity === "warning").length;
  const failCount = items.filter((item) => item.severity === "fail").length;
  const ok = failCount === 0;

  return {
    ok,
    projectId,
    episodeId,
    generatedAt: new Date().toISOString(),
    passCount,
    warningCount,
    failCount,
    items,
    message: ok
      ? warningCount === 0
        ? `出海与成片预检全部通过（${passCount} 项通过）`
        : `出海预检无阻断项，发现 ${warningCount} 项合规/体验优化建议`
      : `出海预检发现 ${failCount} 项阻断问题与 ${warningCount} 项提示，请修复后再交付`,
  };
}
