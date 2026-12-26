import { statSync } from "node:fs";
import path from "node:path";
import type { FfmpegStatus } from "../../shared/ipc-contract";

type MediaLocation = { source: string; ffmpeg: string; ffprobe: string };
type MediaPaths = {
  resources?: string;
  winRelease: boolean;
  ffmpeg?: string;
  ffprobe?: string;
  searchPath: string;
};

/** Never resolve bare names again from a render job's working directory. */
export function mediaLocations(paths: MediaPaths): MediaLocation[] {
  const suffix = process.platform === "win32" ? ".exe" : "";
  const fromDir = (source: string, dir: string): MediaLocation => ({
    source, ffmpeg: path.resolve(dir, `ffmpeg${suffix}`), ffprobe: path.resolve(dir, `ffprobe${suffix}`),
  });
  const bundled = paths.resources && fromDir("应用资源", path.join(paths.resources, "media"));
  const list: MediaLocation[] = [];
  if (paths.winRelease && bundled) list.push(bundled);
  const ffmpeg = paths.ffmpeg?.trim(), ffprobe = paths.ffprobe?.trim();
  if (ffmpeg || ffprobe) {
    const custom = fromDir("指定路径", path.dirname(ffmpeg || ffprobe!));
    if (ffmpeg) custom.ffmpeg = path.resolve(ffmpeg);
    if (ffprobe) custom.ffprobe = path.resolve(ffprobe);
    list.push(custom);
  }
  if (!paths.winRelease) {
    if (bundled) list.push(bundled);
    list.push(fromDir("工作目录", "resources/media"));
  }
  for (const component of paths.searchPath.split(path.delimiter)) {
    const dir = component.trim().replace(/^"(.*)"$/, "$1");
    if (path.isAbsolute(dir)) list.push(fromDir("系统 PATH", dir));
  }
  const seen = new Set<string>();
  return list.filter(pair => {
    const key = JSON.stringify([pair.ffmpeg, pair.ffprobe]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function mediaFileRevision(file: string): string | null {
  try {
    const stat = statSync(file);
    return stat.isFile() && stat.size > 0
      ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("/")
      : null;
  } catch { return null; }
}

type VersionProbe = (file: string) => Promise<string>;
type Cache = { key: string; status: FfmpegStatus };

export async function findMediaPair(
  locations: MediaLocation[], readVersion: VersionProbe, cached?: Cache,
): Promise<Cache> {
  const version = async (file: string, kind: "ffmpeg" | "ffprobe") => {
    try {
      const line = (await readVersion(file)).split(/\r?\n/, 1)[0]?.trim() ?? "";
      const match = /^(ffmpeg|ffprobe) version (\S+)/i.exec(line);
      return match?.[1]?.toLowerCase() === kind ? { line, id: match[2]! } : null;
    } catch { return null; }
  };
  const attempts: unknown[] = [];
  const errors: string[] = [];
  for (const pair of locations) {
    const a = mediaFileRevision(pair.ffmpeg), b = mediaFileRevision(pair.ffprobe);
    attempts.push([pair, a, b]);
    if (!a || !b) {
      if (pair.source !== "系统 PATH" || a || b)
        errors.push(`${pair.source}缺少可读的${!a && !b ? " FFmpeg 和 FFprobe" : !a ? " FFmpeg" : " FFprobe"}`);
      continue;
    }
    const key = JSON.stringify(attempts);
    if (cached?.key === key) return cached;
    const [encoder, probe] = await Promise.all([version(pair.ffmpeg, "ffmpeg"), version(pair.ffprobe, "ffprobe")]);
    if (!encoder || !probe) {
      const which = [!encoder && "FFmpeg", !probe && "FFprobe"].filter(Boolean).join(" 和 ");
      errors.push(`${pair.source}的 ${which} 无法执行或版本无效`);
    } else if (encoder.id !== probe.id) {
      errors.push(`${pair.source}的版本不一致（FFmpeg ${encoder.id}、FFprobe ${probe.id}）`);
    } else if (a !== mediaFileRevision(pair.ffmpeg) || b !== mediaFileRevision(pair.ffprobe)) {
      errors.push(`${pair.source}的文件已变化`);
    } else {
      const notice = errors.length ? `${errors[0]}，已整套改用` : "已使用";
      return { key, status: {
        available: true, ffmpegPath: pair.ffmpeg, ffprobePath: pair.ffprobe, version: encoder.line,
        message: `${notice}${pair.source}中的 FFmpeg 和 FFprobe（${encoder.id}）。`,
      } };
    }
  }
  return { key: "", status: {
    available: false, ffmpegPath: null, ffprobePath: null, version: null,
    message: `${errors.slice(0, 3).join("，") || "未找到可用的媒体工具"}。请修复安装包的 resources/media，或在同一 PATH 目录安装同版本 FFmpeg 和 FFprobe 后重新检测。`,
  } };
}
