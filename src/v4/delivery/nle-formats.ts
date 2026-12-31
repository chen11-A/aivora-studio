import type { MediaProbe, MediaRenderOptions } from "../media";
import { TICKS_PER_SECOND, ticksPerFrame, type RenderPlan } from "../timeline";

export interface OtioManifestView {
  readonly plan: RenderPlan;
  readonly media: readonly {
    readonly assetId: string;
    readonly path: string;
    readonly sha256: string;
    readonly byteLength: number;
    readonly probe: MediaProbe;
  }[];
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function buildFcpxml(name: string, manifest: OtioManifestView): string {
  const { plan, media } = manifest;
  const mediaById = new Map(media.map((item, idx) => [item.assetId, { ...item, refId: `r_asset_${idx + 1}` }]));
  const frameDur = `${plan.frameRate.den * (TICKS_PER_SECOND / plan.frameRate.num)}/${TICKS_PER_SECOND}s`;
  const assetsXml = media.map((item, idx) => {
    const hasVideo = item.probe.kind === "video" ? "1" : "0";
    const hasAudio = item.probe.audio ? "1" : "0";
    return `    <asset id="r_asset_${idx + 1}" name="${xmlEscape(item.assetId)}" src="./${xmlEscape(item.path)}" start="0s" duration="${item.probe.durationTick}/${TICKS_PER_SECOND}s" hasVideo="${hasVideo}" hasAudio="${hasAudio}" format="r_fmt"/>`;
  }).join("\n");

  const attachedAudioByFirstClip = plan.audioSpans.map((span, idx) => {
    const asset = mediaById.get(span.assetId)!;
    const dur = span.timelineEndTick - span.timelineStartTick;
    return `            <asset-clip name="${xmlEscape(span.clipId)}" lane="-${idx + 1}" ref="${asset.refId}" offset="${span.timelineStartTick}/${TICKS_PER_SECOND}s" start="${span.sourceInTick}/${TICKS_PER_SECOND}s" duration="${dur}/${TICKS_PER_SECOND}s" role="dialogue"/>`;
  }).join("\n");

  const spineXml = plan.videoSpans.map((span, idx) => {
    const asset = mediaById.get(span.assetId)!;
    const dur = span.timelineEndTick - span.timelineStartTick;
    const attached = idx === 0 && attachedAudioByFirstClip ? `\n${attachedAudioByFirstClip}\n          ` : "";
    return `          <asset-clip name="${xmlEscape(span.clipId)}" ref="${asset.refId}" offset="${span.timelineStartTick}/${TICKS_PER_SECOND}s" start="${span.sourceInTick}/${TICKS_PER_SECOND}s" duration="${dur}/${TICKS_PER_SECOND}s">${attached}</asset-clip>`;
  }).join("\n");

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE fcpxml>`,
    `<fcpxml version="1.10">`,
    `  <resources>`,
    `    <format id="r_fmt" name="FFVideoFormatRateUndefined" frameDuration="${frameDur}" width="${plan.width}" height="${plan.height}"/>`,
    assetsXml,
    `  </resources>`,
    `  <library>`,
    `    <event name="${xmlEscape(name)}">`,
    `      <project name="${xmlEscape(name)}">`,
    `        <sequence format="r_fmt" duration="${plan.totalTicks}/${TICKS_PER_SECOND}s" tcStart="0s" tcFormat="NDF">`,
    `          <spine>`,
    spineXml,
    `          </spine>`,
    `        </sequence>`,
    `      </project>`,
    `    </event>`,
    `  </library>`,
    `</fcpxml>\n`,
  ].join("\n");
}

export function buildPremiereXml(name: string, manifest: OtioManifestView): string {
  const { plan, media } = manifest;
  const mediaById = new Map(media.map((item, idx) => [item.assetId, { ...item, fileId: `file-${idx + 1}` }]));
  const timebase = Math.max(1, Math.round(plan.frameRate.num / plan.frameRate.den));
  const ntsc = plan.frameRate.num % plan.frameRate.den !== 0 ? "TRUE" : "FALSE";
  const fTicks = ticksPerFrame(plan.frameRate);
  const declaredFiles = new Set<string>();

  const renderFileTag = (assetId: string): string => {
    const item = mediaById.get(assetId)!;
    if (declaredFiles.has(item.fileId)) return `            <file id="${item.fileId}"/>`;
    declaredFiles.add(item.fileId);
    const durFrames = Math.max(1, Math.round(item.probe.durationTick / fTicks));
    return [
      `            <file id="${item.fileId}">`,
      `              <name>${xmlEscape(item.path.split("/").pop() ?? item.assetId)}</name>`,
      `              <pathurl>./${xmlEscape(item.path)}</pathurl>`,
      `              <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
      `              <duration>${durFrames}</duration>`,
      `            </file>`,
    ].join("\n");
  };

  const videoItems = plan.videoSpans.map((span, idx) => {
    const startF = Math.round(span.timelineStartTick / fTicks);
    const endF = Math.round(span.timelineEndTick / fTicks);
    const inF = Math.round(span.sourceInTick / fTicks);
    const outF = Math.round(span.sourceOutTick / fTicks);
    return [
      `          <clipitem id="vclip-${idx + 1}">`,
      `            <name>${xmlEscape(span.clipId)}</name>`,
      `            <duration>${endF - startF}</duration>`,
      `            <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
      `            <start>${startF}</start>`,
      `            <end>${endF}</end>`,
      `            <in>${inF}</in>`,
      `            <out>${outF}</out>`,
      renderFileTag(span.assetId),
      `          </clipitem>`,
    ].join("\n");
  }).join("\n");

  const audioItems = plan.audioSpans.map((span, idx) => {
    const startF = Math.round(span.timelineStartTick / fTicks);
    const endF = Math.max(startF + 1, Math.round(span.timelineEndTick / fTicks));
    const inF = Math.round(span.sourceInTick / fTicks);
    const outF = Math.max(inF + 1, Math.round(span.sourceOutTick / fTicks));
    return [
      `          <clipitem id="aclip-${idx + 1}">`,
      `            <name>${xmlEscape(span.clipId)}</name>`,
      `            <duration>${endF - startF}</duration>`,
      `            <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
      `            <start>${startF}</start>`,
      `            <end>${endF}</end>`,
      `            <in>${inF}</in>`,
      `            <out>${outF}</out>`,
      renderFileTag(span.assetId),
      `          </clipitem>`,
    ].join("\n");
  }).join("\n");

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE xmeml>`,
    `<xmeml version="5">`,
    `  <sequence id="seq-1">`,
    `    <name>${xmlEscape(name)}</name>`,
    `    <duration>${plan.totalFrames}</duration>`,
    `    <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
    `    <media>`,
    `      <video>`,
    `        <format><samplecharacteristics><width>${plan.width}</width><height>${plan.height}</height></samplecharacteristics></format>`,
    `        <track>`,
    videoItems,
    `        </track>`,
    `      </video>`,
    `      <audio>`,
    `        <track>`,
    audioItems,
    `        </track>`,
    `      </audio>`,
    `    </media>`,
    `  </sequence>`,
    `</xmeml>\n`,
  ].join("\n");
}

export function buildJianyingDraft(
  name: string,
  revision: number | string,
  manifest: OtioManifestView,
  renderOptions?: MediaRenderOptions,
): { content: string; meta: string } {
  const { plan, media } = manifest;
  const toUs = (tick: number) => Math.round((tick * 1_000_000) / TICKS_PER_SECOND);
  const videoMaterials = media.filter((m) => m.probe.kind === "video").map((m) => ({
    id: `mat_v_${m.assetId}`,
    type: "video",
    path: `./${m.path}`,
    width: m.probe.video?.width ?? plan.width,
    height: m.probe.video?.height ?? plan.height,
    duration: toUs(m.probe.durationTick),
  }));
  const audioMaterials = media.filter((m) => m.probe.kind === "audio").map((m) => ({
    id: `mat_a_${m.assetId}`,
    type: "extract_music",
    path: `./${m.path}`,
    duration: toUs(m.probe.durationTick),
  }));
  const cues = renderOptions?.subtitles?.plan.cues ?? [];
  const textMaterials = cues.map((cue, idx) => ({
    id: `mat_t_${idx + 1}`,
    type: "subtitle",
    content: cue.text,
  }));

  const tracks: unknown[] = [
    {
      id: "track-video-main",
      type: "video",
      segments: plan.videoSpans.map((span, idx) => ({
        id: `seg_v_${idx + 1}`,
        material_id: `mat_v_${span.assetId}`,
        source_timerange: { start: toUs(span.sourceInTick), duration: toUs(span.sourceOutTick - span.sourceInTick) },
        target_timerange: { start: toUs(span.timelineStartTick), duration: toUs(span.timelineEndTick - span.timelineStartTick) },
      })),
    },
  ];
  for (const trackId of new Set(plan.audioSpans.map(span=>span.trackId))) {
    tracks.push({
      id: trackId,
      type: "audio",
      segments: plan.audioSpans.flatMap((span, idx) => span.trackId!==trackId?[]:[{
        id: `seg_a_${idx + 1}`,
        material_id: `mat_a_${span.assetId}`,
        source_timerange: { start: toUs(span.sourceInTick), duration: toUs(span.sourceOutTick - span.sourceInTick) },
        target_timerange: { start: toUs(span.timelineStartTick), duration: toUs(span.timelineEndTick - span.timelineStartTick) },
      }]),
    });
  }
  if (cues.length > 0) {
    tracks.push({
      id: "track-text-subtitles",
      type: "text",
      segments: cues.map((cue, idx) => ({
        id: `seg_t_${idx + 1}`,
        source_line_id:cue.lineId,
        source_beat_id:cue.beatId,
        material_id: `mat_t_${idx + 1}`,
        target_timerange: { start: toUs(cue.startTick), duration: toUs(cue.endTick - cue.startTick) },
      })),
    });
  }

  const content = JSON.stringify({
    id: `aivora-jianying-${String(revision)}`,
    name,
    duration: toUs(plan.totalTicks),
    fps: plan.frameRate.num / plan.frameRate.den,
    canvas_config: { width: plan.width, height: plan.height, ratio: plan.width >= plan.height ? "16:9" : "9:16" },
    materials: { videos: videoMaterials, audios: audioMaterials, texts: textMaterials },
    tracks,
  }, null, 2) + "\n";

  const meta = JSON.stringify({
    draft_name: name,
    draft_fold_path: ".",
    draft_materials_copied: true,
    tm_duration: toUs(plan.totalTicks),
    receiving_client: "not-tested",
  }, null, 2) + "\n";

  return { content, meta };
}
