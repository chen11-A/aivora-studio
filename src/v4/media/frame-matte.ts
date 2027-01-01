import { resolve } from "node:path";
import { probeMedia } from "./probe";
import { LOCAL_INPUT_OPTIONS, runMediaBuffer } from "./process";
import type { MediaTools } from "./types";

/** Zero-based, half-open decoded frame numbers. Heights in original luma pixels. */
export type MatteRun = { first: number; end: number; top: number; bottom: number };

const WIDTH = 80, DEPTH = 64, BYTES = WIDTH * DEPTH * 2;
const MIN = 10, MAX = 58, MIN_FRAMES = 15;

// Only paired, flat black strips with a sharp transition into image content.
// Do not bridge a missing frame: it may contain subtitles, a fade, or a new cut.
function edge(data: Buffer, offset: number, step: number): number {
  function row(i: number) {
    const pos = offset + i * step;
    let sum = 0, peak = 0;
    for (let x = 0; x < WIDTH; x++) {
      const value = data[pos+x]!;
      sum += value;
      peak = Math.max(peak, value);
    }
    return { mean: sum/WIDTH, peak };
  }
  for (let y = 0; y <= MAX; y++) {
    const {mean,peak} = row(y);
    if (peak <= 24 && mean <= 19) continue;
    if (y < MIN) return 0;
    const next = Math.min(row(y+1).mean, row(y+2).mean);
    if (next < 28 || row(y+4).mean < 26) return 0;
    // A rescaled matte can have a two-row ramp. Count only the dim transition
    // rows to avoid mirroring a dark line; never remove fully lit edge rows.
    const ramp = (i: number) => {
      const a=row(i), b=row(i+1), c=row(i+2);
      return a.mean-16 < .8 * (Math.min(b.mean,c.mean)-16) && a.peak < b.peak*.88;
    };
    return y + (ramp(y) ? (ramp(y+1) ? 2 : 1) : 0);
  }
  return 0;
}

function median(values: number[]): number {
  return values.sort((a,b) => a-b)[Math.floor(values.length/2)]!;
}

/** Local SDR landscape trial masters only. No resampling of the vertical axis or clock. */
export async function scanMatte(path: string, tools: MediaTools, signal?: AbortSignal): Promise<MatteRun[]> {
  const file = resolve(path);
  const {video} = await probeMedia(file, tools, signal, {requireUniformVideoDimensions: true});
  if (!video || video.width !== 640 || video.height !== 360 || video.startTick !== 0 ||
      video.frameRate.num !== 30 * video.frameRate.den || video.frameCount > 6000) {
    throw new Error("黑边检查仅适用于从零开始、640×360、30fps、最长 200 秒的试剪。");
  }
  const bytes = video.frameCount * BYTES;
  const data = await runMediaBuffer(tools.ffmpegPath, [
    "-nostdin","-v","error","-xerror",...LOCAL_INPUT_OPTIONS,"-i",file,
    "-filter_complex",`[0:${video.streamIndex}]format=yuv420p,extractplanes=y,scale=${WIDTH}:360:flags=area,split[t][b];`+
      `[t]crop=${WIDTH}:${DEPTH}:0:0[up];[b]crop=${WIDTH}:${DEPTH}:0:${360-DEPTH}[down];[up][down]vstack=inputs=2[edges]`,
    "-map","[edges]","-fps_mode","passthrough","-pix_fmt","gray","-f","rawvideo","pipe:1",
  ], signal, bytes);
  if (data.length !== bytes) throw new Error("黑边取样帧数与视频时间戳不一致。");
  const runs: MatteRun[] = [];
  const tops: number[] = [], bottoms: number[] = [];
  function flush(end: number) {
    if (tops.length >= MIN_FRAMES) {
      runs.push({first: end-tops.length, end, top: median(tops), bottom: median(bottoms)});
    }
    tops.length = bottoms.length = 0;
  }
  for (let f = 0; f < video.frameCount; f++) {
    const top = edge(data,f*BYTES,WIDTH);
    const bottom = edge(data,(f+1)*BYTES-WIDTH,-WIDTH);
    if (top < MIN || bottom < MIN || top > MAX || bottom > MAX || Math.abs(top-bottom)>6) {
      flush(f);
      continue;
    }
    if (tops.length && (Math.abs(top-tops[0]!)>2 || Math.abs(bottom-bottoms[0]!)>2)) flush(f);
    tops.push(top);
    bottoms.push(bottom);
  }
  flush(video.frameCount);
  return runs;
}

/** FFmpeg graph. Unaffected pixels retain their source coordinates and timing.
 * Mirror only a shallow strip of rows, then extend their colour. A static soft mask
 * blurs progressively outwards, never moving the image or duplicating full faces. */
export function matteFilter(runs: MatteRun[], height: number): string {
  if (height !== 360) throw new Error("黑边延拓只支持 640×360 试剪。");
  if (!runs.length) return "[matte_in]null[matte_out]";
  const groups = new Map<string,{top:number;bottom:number;when:string[]}>();
  let previous = 0;
  for (const {first,end,top,bottom} of runs) {
    if (![first,end,top,bottom].every(Number.isSafeInteger) || first<previous || end<=first || end>6000 ||
        Math.min(top,bottom)<MIN || Math.max(top,bottom)>MAX || Math.abs(top-bottom)>6) {
      throw new Error("黑边范围、顺序或高度不符合试剪要求。");
    }
    previous = end;
    const key = `${top}/${bottom}`;
    const group = groups.get(key) ?? {top,bottom,when:[]};
    group.when.push(`between(n,${first},${end-1})`);
    groups.set(key,group);
  }
  if (groups.size > 16 || runs.length > 80) throw new Error("黑边变化过多，需逐段复核。");
  const graph: string[] = [];
  let input = "matte_in";
  let i = 0;
  for (const {top,bottom,when} of groups.values()) {
    i++;
    const output = i === groups.size ? "matte_out" : "matte_tmp"+i;
    const gate = `enable='${when.join("+")}'`;
    const mask = (s:number) => `'255*clip(max(${Math.floor(top/s)}-Y,Y-H+1+${Math.floor(bottom/s)})*${s}/6,0,1)'`;
    graph.push(
      `[${input}]split[sharp${i}][soft${i}]`,
      `[sharp${i}]fillborders=top=${top}:bottom=${bottom}:mode=mirror:${gate}[rim${i}]`,
      `[soft${i}]fillborders=top=${top}:bottom=${bottom}:mode=mirror:${gate},`+
        `fillborders=top=${Math.max(0,top-15)}:bottom=${Math.max(0,bottom-15)}:mode=smear:${gate},`+
        `gblur=sigma=14:sigmaV=7:${gate}[blur${i}]`,
      `nullsrc=size=640x360:rate=30,trim=end_frame=1,geq=lum=${mask(1)}:cb=${mask(2)}:cr=${mask(2)}[alpha${i}]`,
      `[rim${i}][blur${i}][alpha${i}]maskedmerge=${gate}[${output}]`,
    );
    input = output;
  }
  return graph.join(";");
}
