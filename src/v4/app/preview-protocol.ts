import { protocol } from "electron";
import { createReadStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";

protocol.registerSchemesAsPrivileged([{
  scheme: "aivora-preview",
  privileges: { secure: true, standard: true, stream: true, supportFetchAPI: true },
}]);

interface PreviewFile { path: string; contentType: string; reusableMovie: boolean | "trial" }
const files = new Map<string, PreviewFile>();

export function publishPreview(path: string, contentType: string, reusableMovie: boolean | "trial" = false): string {
  if (reusableMovie) {
    // A retimed comparison is separate from the cached, unmodified programme.
    for (const [key,file] of files) if (file.reusableMovie === reusableMovie) { files.delete(key); void unlink(file.path).catch(() => {}); }
  }
  const token = randomUUID();
  files.set(token, { path, contentType, reusableMovie });
  // Bound render-cache lifetime. Main exclusively creates these paths in a session cache.
  while (files.size > 24) {
    const oldest = Array.from(files).find(([,file])=>!file.reusableMovie)?.[0];
    if (!oldest) break;
    const file = files.get(oldest);
    files.delete(oldest);
    if (file) void unlink(file.path).catch(() => {});
  }
  return `aivora-preview://local/${token}`;
}

/** Only revoke a private URL minted by publishPreview. */
export function revokePreview(url:string):void {
  const key=url.slice("aivora-preview://local/".length),file=files.get(key);
  if(url===`aivora-preview://local/${key}`&&file){files.delete(key);void unlink(file.path).catch(()=>{});}
}

export function invalidatePreviews(): void {
  for (const file of files.values()) void unlink(file.path).catch(() => {});
  files.clear();
}

export function installPreviewProtocol(): void {
  protocol.handle("aivora-preview", async (request) => {
    const url = new URL(request.url);
    const item = url.hostname === "local" ? files.get(url.pathname.slice(1)) : undefined;
    if (!item || request.method !== "GET") return new Response("Not found", { status: 404 });
    try {
      const { size } = await stat(item.path);
      const headers = new Headers({
        "Content-Type": item.contentType, "Accept-Ranges": "bytes", "Cache-Control": "no-store",
      });
      let start = 0;
      let end = size - 1;
      let status = 200;
      const range = request.headers.get("range");
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match || (!match[1] && !match[2])) {
          return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
        }
        if (match[1]) {
          start = Number(match[1]);
          if (match[2]) end = Math.min(end, Number(match[2]));
        } else {
          start = Math.max(0, size - Number(match[2]));
        }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
          return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
        }
        status = 206;
        headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
      }
      headers.set("Content-Length", String(end - start + 1));
      const stream = createReadStream(item.path, { start, end });
      return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, { status, headers });
    } catch {
      return new Response("Preview unavailable", { status: 404 });
    }
  });
}
