import { constants, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { exportMp4, type MediaRenderOptions, type MediaTools, type ResolveMedia } from "../media";
import { checkAbort, fingerprint, flushFile } from "../media/process";
import { exportSrt } from "../subtitles";
import { compileTimeline, isRetimed, type RenderPlan } from "../timeline";
import { exportOtioPackage, verifyOtioPackage, type OtioOptions, type OtioPackageResult } from "./index";
import { buildFcpxml, buildJianyingDraft, buildPremiereXml, type OtioManifestView } from "./nle-formats";

export type NleHandoffFormat = "otio" | "fcpxml" | "premiere" | "jianying" | "all";

export interface MultiNleHandoffOptions extends OtioOptions {
  readonly format?: NleHandoffFormat;
  readonly renderOptions?: MediaRenderOptions;
}

export interface MultiNleHandoffResult extends OtioPackageResult {
  readonly baked: boolean;
  readonly bakedEffects: readonly string[];
  readonly formats: readonly ("otio" | "fcpxml" | "premiere" | "jianying")[];
  readonly files: readonly string[];
}

interface HandoffFileDigest {
  readonly path: string;
  readonly sha256: string;
  readonly byteLength: number;
}

interface MultiNleSidecar {
  readonly schema: "aivora-multi-nle-handoff-v1";
  readonly name: string;
  readonly revision: number | string;
  readonly baked: boolean;
  readonly bakedEffects: readonly string[];
  readonly formats: readonly ("otio" | "fcpxml" | "premiere" | "jianying")[];
  readonly receivingClient: "not-tested";
  readonly files: readonly HandoffFileDigest[];
}

const sha256Text = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function resolveFormats(format: NleHandoffFormat = "all"): ("otio" | "fcpxml" | "premiere" | "jianying")[] {
  if (format === "all") return ["otio", "fcpxml", "premiere", "jianying"];
  return format === "otio" ? ["otio"] : ["otio", format];
}

function detectBakedEffects(plan: RenderPlan, options: MultiNleHandoffOptions): string[] {
  const effects = new Set<string>(options.unsupportedFeatures ?? []);
  if (plan.transitions.length > 0) effects.add("叠化转场");
  if (plan.videoSpans.some(s=>s.lockedSource)) effects.add("局部换画与保留原声");
  if (plan.videoSpans.some((span) => isRetimed(span.retime))) effects.add("变速/定格");
  if (plan.audioMode === "mixed") effects.add("多轨原声与独立音轨混音");
  if (plan.dialogueDucking) effects.add("对白优先自动闪避包络");
  if (plan.audioSpans.some((span) => span.gain !== 1)) effects.add("独立音轨增益调整");
  if (plan.audioSpans.some((span) => (span.pan ?? 0) !== 0)) effects.add("独立音轨声像平衡");
  if (options.renderOptions?.overlay?.clips.length) effects.add("V2 叠加画中画/名条");
  if (options.renderOptions?.subtitles?.plan.cues.length) effects.add("烧录字幕与逐词高亮");
  if (options.renderOptions?.loudness) effects.add("响度标准化 (-16 LUFS)");
  return [...effects];
}

function buildBakedNotes(
  options: MultiNleHandoffOptions,
  baked: boolean,
  bakedEffects: readonly string[],
  formats: readonly string[],
  extraFiles: readonly string[],
): string {
  return [
    `# AIVORA v4 多 NLE 本地可编辑交接说明`,
    ``,
    `- **工程名称**：${options.name}`,
    `- **工程修订**：${String(options.revision)}`,
    `- **导出格式**：${formats.join(", ")}`,
    `- **本地预烘焙状态**：${baked ? "已启用本地确定性预烘焙衍生片（避免特效/混音静默丢失）" : "未触发烘焙（纯硬切与独立音轨原样直出）"}`,
    `- **预烘焙包含效果**：${bakedEffects.length ? bakedEffects.join("、") : "无"}`,
    `- **包内文件清单**：timeline.otio, manifest.json${extraFiles.length ? ", " + extraFiles.join(", ") : ""}`,
    `- **客户端实机验证状态**：\`receivingClient: not-tested\`（本包已完成包内全部相对路径与媒体 SHA-256 自包含校验；未在 CI 中声称已完成商业剪辑软件桌面客户端导入验证。）`,
    ``,
  ].join("\n");
}

/**
 * Exports a self-contained, relative-path Multi-NLE handoff package (`timeline.otio`, `timeline.fcpxml`,
 * `timeline.premiere.xml`, `draft_content.json` + `draft_meta_info.json`, `BAKED_NOTES.md`, and optional `subtitles.srt`).
 * Whenever transitions, retime/hold, mixed audio/ducking/gain/pan, V2 overlays, or subtitles are active,
 * locally bakes a frame-accurate CFR derivative MP4 (while also archiving raw source files under `sources/`)
 * so zero authored effects are silently dropped.
 */
export async function exportMultiNleHandoffPackage(
  plan: RenderPlan,
  resolveMedia: ResolveMedia,
  outputDirectory: string,
  tools: MediaTools,
  options: MultiNleHandoffOptions,
  signal?: AbortSignal,
): Promise<MultiNleHandoffResult> {
  checkAbort(signal);
  const resolvedOut = resolve(outputDirectory);
  if (existsSync(resolvedOut)) {
    throw new Error("交接输出目录已存在，拒绝覆盖用户目录。");
  }
  const formats = resolveFormats(options.format ?? "all");
  const bakedEffects = detectBakedEffects(plan, options);

  let otioResult: OtioPackageResult | undefined;
  let baked = bakedEffects.length > 0;

  if (!baked) {
    try {
      otioResult = await exportOtioPackage(
        plan,
        resolveMedia,
        resolvedOut,
        tools,
        { name: options.name, revision: options.revision, purpose: options.purpose },
        signal,
      );
    } catch (err) {
      checkAbort(signal);
      if (existsSync(resolvedOut)) throw err;
      baked = true;
      bakedEffects.push("源视频画幅适配或时间戳零起点规整");
    }
  }

  const tempBakeDir = baked ? await mkdtemp(join(tmpdir(), "aivora-nle-bake-")) : undefined;
  try {
    if (baked && tempBakeDir) {
      const bakedMasterPath = join(tempBakeDir, "baked-master.mp4");
      await exportMp4(plan, resolveMedia, bakedMasterPath, tools, signal, options.renderOptions ?? {});
      const bakedPlan = compileTimeline({
        version: 1,
        frameRate: plan.frameRate,
        width: plan.width,
        height: plan.height,
        audioMode: "native",
        tracks: [{
          id: "V1-BakedMaster",
          kind: "video",
          clips: [{
            id: "baked-master-clip",
            assetId: "baked-master",
            sourceInTick: 0,
            sourceOutTick: plan.totalTicks,
            timelineStartTick: 0,
          }],
        }],
      });
      otioResult = await exportOtioPackage(
        bakedPlan,
        () => bakedMasterPath,
        resolvedOut,
        tools,
        { name: options.name, revision: options.revision, purpose: options.purpose },
        signal,
      );
    }

    const root = otioResult!.directory;
    const rawManifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as OtioManifestView;
    const extraWritten: HandoffFileDigest[] = [];

    const writePackageText = async (relPath: string, content: string) => {
      checkAbort(signal);
      const full = join(root, relPath);
      await writeFile(full, content, { flag: "wx", encoding: "utf8" });
      await flushFile(full);
      extraWritten.push({
        path: relPath,
        sha256: sha256Text(content),
        byteLength: Buffer.byteLength(content, "utf8"),
      });
    };

    if (baked) {
      const rawIds = new Set([
        ...plan.videoSpans.flatMap((s) => s.lockedSource?[s.assetId,s.lockedSource.assetId]:[s.assetId]),
        ...plan.audioSpans.map((s) => s.assetId),
        ...(options.renderOptions?.overlay?.clips.map((c) => c.assetId) ?? []),
      ]);
      await mkdir(join(root, "sources"), { recursive: true });
      const copiedSources = new Set<string>();
      for (const assetId of rawIds) {
        checkAbort(signal);
        const src = await realpath(await resolveMedia(assetId));
        const fp = await fingerprint(src, signal);
        const ext = extname(src).slice(1).toLowerCase() || "bin";
        const rel = `sources/${fp.sha256}.${ext}`;
        if (!copiedSources.has(rel)) {
          const dest = join(root, rel);
          await copyFile(src, dest, constants.COPYFILE_EXCL);
          await flushFile(dest);
          copiedSources.add(rel);
          extraWritten.push({ path: rel, sha256: fp.sha256, byteLength: fp.byteLength });
        }
      }
    }

    if (options.renderOptions?.subtitles?.plan.cues.length) {
      await writePackageText("subtitles.srt", exportSrt(options.renderOptions.subtitles.plan));
      await writePackageText("subtitles.source.json",JSON.stringify({
        mode:"burned-in",language:options.renderOptions.subtitles.plan.language,
        cues:options.renderOptions.subtitles.plan.cues.map(({lineId,beatId,shotId,startTick,endTick})=>({lineId,beatId,shotId,startTick,endTick})),
      },null,2)+"\n");
    }
    if (formats.includes("fcpxml")) {
      await writePackageText("timeline.fcpxml", buildFcpxml(options.name, rawManifest));
    }
    if (formats.includes("premiere")) {
      await writePackageText("timeline.premiere.xml", buildPremiereXml(options.name, rawManifest));
    }
    if (formats.includes("jianying")) {
      // The master already contains the exact ASS glyphs and highlights.
      // Keep the SRT as an external reference, never overlay it a second time.
      const jy = buildJianyingDraft(options.name, options.revision, rawManifest, baked?undefined:options.renderOptions);
      await writePackageText("draft_content.json", jy.content);
      await writePackageText("draft_meta_info.json", jy.meta);
    }

    const notesBody = buildBakedNotes(options, baked, bakedEffects, formats, extraWritten.map((f) => f.path))+
      (options.renderOptions?.subtitles?.plan.cues.length?"\n字幕已烧入画面。SRT 仅供校对，在此母版上另加字幕会重复显示。\n":"");
    await writePackageText("BAKED_NOTES.md", notesBody);

    const sidecar: MultiNleSidecar = {
      schema: "aivora-multi-nle-handoff-v1",
      name: options.name,
      revision: options.revision,
      baked,
      bakedEffects,
      formats,
      receivingClient: "not-tested",
      files: extraWritten,
    };
    const sidecarPath = join(root, "nle-handoff.json");
    await writeFile(sidecarPath, JSON.stringify(sidecar, null, 2) + "\n", { flag: "wx", encoding: "utf8" });
    await flushFile(sidecarPath);

    return await verifyMultiNleHandoffPackage(root, signal);
  } catch (error) {
    await rm(resolvedOut, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    if (tempBakeDir) await rm(tempBakeDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function verifyMultiNleHandoffPackage(
  directory: string,
  signal?: AbortSignal,
): Promise<MultiNleHandoffResult> {
  const otio = await verifyOtioPackage(directory, signal);
  const root = otio.directory;
  const sidecarFull = join(root, "nle-handoff.json");
  const info = await lstat(sidecarFull);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("多格式交接清单不是普通文件。");
  const sidecar = JSON.parse(await readFile(sidecarFull, "utf8")) as MultiNleSidecar;
  if (sidecar.schema !== "aivora-multi-nle-handoff-v1" || sidecar.receivingClient !== "not-tested") {
    throw new Error("多格式交接清单版本或验证声明无效。");
  }

  for (const entry of sidecar.files) {
    checkAbort(signal);
    if (entry.path.startsWith("/") || entry.path.includes("..") || entry.path.includes("\\")) {
      throw new Error(`非法交接包内相对路径：${entry.path}`);
    }
    const target = resolve(root, entry.path);
    if (dirname(target) !== root && dirname(target) !== join(root, "sources")) {
      throw new Error(`交接文件越出包目录：${entry.path}`);
    }
    const st = await lstat(target);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`交接文件缺失或为符号链接：${entry.path}`);
    const actual = await fingerprint(target, signal);
    if (actual.sha256 !== entry.sha256 || actual.byteLength !== entry.byteLength) {
      throw new Error(`交接文件摘要不匹配：${entry.path}`);
    }
    if (entry.path.endsWith(".xml") || entry.path.endsWith(".fcpxml") || entry.path.endsWith(".json")) {
      const text = await readFile(target, "utf8");
      if (text.includes("file:///") || /"[A-Za-z]:\\\\/.test(text) || text.includes(root)) {
        throw new Error(`交接文件泄露宿主机绝对路径：${entry.path}`);
      }
      if (entry.path.endsWith(".json")) JSON.parse(text);
    }
  }

  return {
    ...otio,
    baked: sidecar.baked,
    bakedEffects: sidecar.bakedEffects,
    formats: sidecar.formats,
    files: ["timeline.otio", "manifest.json", ...sidecar.files.map((f) => f.path), "nle-handoff.json"],
  };
}
