import { createHash } from "node:crypto";
import { finished } from "node:stream/promises";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { TextDecoder } from "node:util";
import { crc32, createInflateRaw } from "node:zlib";

const MAX_ARCHIVE_BYTES = 32 * 1024 ** 3; // 32 GiB ZIP64 ceiling
const MAX_FILES = 100_000;
const MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 256 * 1024;
const UINT32_MAX = 0xffffffff;
const UINT16_MAX = 0xffff;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export type ZipVirtualMount = {
  zipPrefix: string;
  diskPath: string;
};

function failArchive(reason = "无效或不安全的 ZIP / 工程路径"): never {
  throw new Error(reason);
}

export function sanitizeArchiveEntryName(name: string): string[] {
  if (
    !name ||
    /[\\:]/u.test(name) ||
    [...name].some((ch) => (ch.codePointAt(0) ?? 0) < 32) ||
    name.startsWith("/")
  ) {
    failArchive();
  }
  const parts = name.replace(/\/$/, "").split("/");
  if (
    parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        /[. ]$/.test(part) ||
        /[<>"|?*]/.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
    )
  ) {
    failArchive();
  }
  return parts;
}

const normalizedKey = (name: string) => name.replace(/\/$/, "").normalize("NFC").toLowerCase();

async function collectMountedFiles(
  mounts: ReadonlyArray<ZipVirtualMount>,
): Promise<Array<{ rel: string; full: string; size: number }>> {
  const entries: Array<{ rel: string; full: string; size: number }> = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  const pushFile = (rel: string, full: string, size: number) => {
    sanitizeArchiveEntryName(rel);
    const key = normalizedKey(rel);
    if (key.split("/").some(part => /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.git|\.ssh|global\.db|id_(?:rsa|ed25519)|(?:secrets?|credentials?|tokens?|auth)\.(?:json|txt|ya?ml)|.+\.(?:p12|pfx|pem|key))$/i.test(part)))
      failArchive("发现疑似凭据文件，请先移出后再备份。");
    if (seen.has(key)) failArchive("工程中存在重复文件名");
    seen.add(key);
    totalBytes += size;
    if (entries.length >= MAX_FILES || totalBytes > MAX_ARCHIVE_BYTES) {
      failArchive("工程文件数或体积超出安全上限");
    }
    entries.push({ rel, full, size });
  };

  async function walkDir(dir: string, prefix: string): Promise<void> {
    const list = await readdir(dir, { withFileTypes: true });
    for (const item of list.sort((a, b) => a.name.localeCompare(b.name))) {
      if (item.name.endsWith("-wal") || item.name.endsWith("-shm") || item.name === ".cache") continue;
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      const full = path.join(dir, item.name);
      const stat = await lstat(full);
      if (stat.isSymbolicLink()) failArchive("工程目录禁止包含符号链接");
      if (stat.isDirectory()) {
        await walkDir(full, rel);
      } else if (stat.isFile()) {
        pushFile(rel, full, stat.size);
      }
    }
  }

  for (const mount of mounts) {
    const resolved = path.resolve(mount.diskPath);
    if (!existsSync(resolved)) continue;
    const real = await realpath(resolved);
    const st = await lstat(real);
    if (st.isSymbolicLink()) failArchive("工程目录禁止包含符号链接");
    const cleanPrefix = mount.zipPrefix.replace(/^\/+|\/+$/g, "");
    if (st.isFile()) {
      if (!cleanPrefix) failArchive("单文件挂载必须指定归档路径名");
      pushFile(cleanPrefix, real, st.size);
    } else if (st.isDirectory()) {
      await walkDir(real, cleanPrefix);
    }
  }

  if (!entries.some((e) => e.rel === "project.db")) {
    failArchive("归档源目录缺少 project.db");
  }
  return entries;
}

async function computeFileCrc32(filePath: string) {
  const hash = createHash("sha256");
  let checksum = 0;
  for await (const chunk of createReadStream(filePath, { highWaterMark: STREAM_CHUNK_BYTES })) {
    hash.update(chunk as Buffer);
    checksum = crc32(chunk as Buffer, checksum) >>> 0;
  }
  return { checksum: checksum >>> 0, sha: hash.digest("hex") };
}

/**
 * Zero-copy streaming UTF-8 STORE ZIP / ZIP64 writer.
 * Accepts either a single directory path or a virtual mount table (e.g. `project.db` + `assets/` + `.aivora/`)
 * so multi-GB projects stream directly from disk with ~0 temp disk amplification and full >4 GiB ZIP64 support.
 */
export async function writeProjectZip(
  source: string | ReadonlyArray<ZipVirtualMount>,
  outputZipPath: string,
  options?: { forceZip64?: boolean; actual?: ReadonlyMap<string, string | null> },
): Promise<void> {
  const mounts: ReadonlyArray<ZipVirtualMount> =
    typeof source === "string" ? [{ zipPrefix: "", diskPath: source }] : source;
  const files = await collectMountedFiles(mounts);
  const names = new Set(files.map(f => f.rel));
  for (const [name, sha] of options?.actual ?? [])
    if (names.has(name) !== (sha !== null)) failArchive("归档期间素材发生增减，请重试：" + name);
  const target = path.resolve(outputZipPath);
  await mkdir(path.dirname(target), { recursive: true });

  const tempDir = await mkdtemp(path.join(path.dirname(target), ".aivora-zip-"));
  const tempZip = path.join(tempDir, "archive.zip");
  const out = createWriteStream(tempZip);
  const closed = finished(out);
  void closed.catch(() => undefined);
  try {
    const writeBuf = (buf: Buffer) => new Promise<void>((resolveWrite, rejectWrite) =>
      out.write(buf, error => error ? rejectWrite(error) : resolveWrite()));

    const centralRecords: Buffer[] = [];
    let offset = 0n;
    let usedZip64 = Boolean(options?.forceZip64);

    for (const entry of files) {
      const nameBuf = Buffer.from(entry.rel, "utf8");
      const sizeBig = BigInt(entry.size);
      const { checksum, sha } = await computeFileCrc32(entry.full);
      const expected = options?.actual?.get(entry.rel);
      if (expected && expected !== sha) failArchive("归档前素材已更换：" + entry.rel);
      const streamed = createHash("sha256");
      const entryZip64 =
        Boolean(options?.forceZip64) ||
        sizeBig >= BigInt(UINT32_MAX) ||
        offset >= BigInt(UINT32_MAX);
      if (entryZip64) usedZip64 = true;

      let localExtra: Buffer = Buffer.alloc(0);
      if (entryZip64) {
        localExtra = Buffer.alloc(20);
        localExtra.writeUInt16LE(0x0001, 0);
        localExtra.writeUInt16LE(16, 2);
        localExtra.writeBigUInt64LE(sizeBig, 4);
        localExtra.writeBigUInt64LE(sizeBig, 12);
      }

      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(entryZip64 ? 45 : 20, 4);
      localHeader.writeUInt16LE(0x0800, 6); // UTF-8
      localHeader.writeUInt16LE(0, 8); // STORE
      localHeader.writeUInt32LE(checksum, 14);
      localHeader.writeUInt32LE(entryZip64 ? UINT32_MAX : entry.size, 18);
      localHeader.writeUInt32LE(entryZip64 ? UINT32_MAX : entry.size, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(localExtra.length, 28);

      await writeBuf(localHeader);
      await writeBuf(nameBuf);
      if (localExtra.length > 0) await writeBuf(localExtra);

      let streamedBytes = 0;
      if (entry.size > 0) {
        for await (const chunk of createReadStream(entry.full, { highWaterMark: STREAM_CHUNK_BYTES })) {
          const buf = chunk as Buffer;
          streamed.update(buf);
          streamedBytes += buf.length;
          await writeBuf(buf);
        }
      }
      if (streamedBytes !== entry.size || streamed.digest("hex") !== sha) failArchive("归档期间文件内容发生变化：" + entry.rel);

      let cdExtra: Buffer = Buffer.alloc(0);
      if (entryZip64) {
        cdExtra = Buffer.alloc(28);
        cdExtra.writeUInt16LE(0x0001, 0);
        cdExtra.writeUInt16LE(24, 2);
        cdExtra.writeBigUInt64LE(sizeBig, 4);
        cdExtra.writeBigUInt64LE(sizeBig, 12);
        cdExtra.writeBigUInt64LE(offset, 20);
      }

      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(entryZip64 ? 45 : 20, 4);
      central.writeUInt16LE(entryZip64 ? 45 : 20, 6);
      central.writeUInt16LE(0x0800, 8);
      central.writeUInt16LE(0, 10);
      central.writeUInt32LE(checksum, 16);
      central.writeUInt32LE(entryZip64 ? UINT32_MAX : entry.size, 20);
      central.writeUInt32LE(entryZip64 ? UINT32_MAX : entry.size, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt16LE(cdExtra.length, 30);
      central.writeUInt32LE(entryZip64 ? UINT32_MAX : Number(offset), 42);
      centralRecords.push(Buffer.concat([central, nameBuf, cdExtra]));

      offset += BigInt(30 + nameBuf.length + localExtra.length + entry.size);
    }

    const centralDir = Buffer.concat(centralRecords);
    const cdSizeBig = BigInt(centralDir.length);
    const countBig = BigInt(files.length);
    const needZip64Eocd =
      usedZip64 ||
      files.length >= UINT16_MAX ||
      cdSizeBig >= BigInt(UINT32_MAX) ||
      offset >= BigInt(UINT32_MAX);

    await writeBuf(centralDir);

    if (needZip64Eocd) {
      const zip64EocdOffset = offset + cdSizeBig;
      const z64Eocd = Buffer.alloc(56);
      z64Eocd.writeUInt32LE(0x06064b50, 0);
      z64Eocd.writeBigUInt64LE(44n, 4);
      z64Eocd.writeUInt16LE(45, 12);
      z64Eocd.writeUInt16LE(45, 14);
      z64Eocd.writeBigUInt64LE(countBig, 24);
      z64Eocd.writeBigUInt64LE(countBig, 32);
      z64Eocd.writeBigUInt64LE(cdSizeBig, 40);
      z64Eocd.writeBigUInt64LE(offset, 48);

      const z64Locator = Buffer.alloc(20);
      z64Locator.writeUInt32LE(0x07064b50, 0);
      z64Locator.writeUInt32LE(0, 4);
      z64Locator.writeBigUInt64LE(zip64EocdOffset, 8);
      z64Locator.writeUInt32LE(1, 16);

      await writeBuf(z64Eocd);
      await writeBuf(z64Locator);
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(files.length >= UINT16_MAX ? UINT16_MAX : files.length, 8);
    eocd.writeUInt16LE(files.length >= UINT16_MAX ? UINT16_MAX : files.length, 10);
    eocd.writeUInt32LE(cdSizeBig >= BigInt(UINT32_MAX) ? UINT32_MAX : centralDir.length, 12);
    eocd.writeUInt32LE(offset >= BigInt(UINT32_MAX) ? UINT32_MAX : Number(offset), 16);
    await writeBuf(eocd);

    out.end(); await closed;
    await rename(tempZip, target);
  } finally {
    out.destroy(); await closed.catch(() => undefined);
    await rm(tempDir, { recursive: true, force: true });
  }
}

function parseZip64ExtraField(
  extra: Buffer,
  needUncomp: boolean,
  needComp: boolean,
  needOffset: boolean,
): { uncompSize?: number; compSize?: number; localOffset?: number } {
  let p = 0;
  while (p + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(p);
    const dataSize = extra.readUInt16LE(p + 2);
    p += 4;
    if (p + dataSize > extra.length) break;
    if (headerId === 0x0001) {
      let q = p;
      const out: { uncompSize?: number; compSize?: number; localOffset?: number } = {};
      if (needUncomp && q + 8 <= p + dataSize) {
        out.uncompSize = Number(extra.readBigUInt64LE(q));
        q += 8;
      }
      if (needComp && q + 8 <= p + dataSize) {
        out.compSize = Number(extra.readBigUInt64LE(q));
        q += 8;
      }
      if (needOffset && q + 8 <= p + dataSize) {
        out.localOffset = Number(extra.readBigUInt64LE(q));
      }
      return out;
    }
    p += dataSize;
  }
  return {};
}

export async function extractProjectZip(zipPath: string, destinationDir: string): Promise<void> {
  const fh = await open(path.resolve(zipPath), "r");
  const stageDir = await mkdtemp(path.join(path.dirname(path.resolve(destinationDir)), ".aivora-unzip-"));
  try {
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size < 22 || stat.size > MAX_ARCHIVE_BYTES) failArchive();

    const tailSize = Math.min(stat.size, 65_636);
    const tail = Buffer.alloc(tailSize);
    const tailBaseOffset = stat.size - tailSize;
    await fh.read(tail, 0, tailSize, tailBaseOffset);
    let eocdOffset = -1;
    for (let i = tailSize - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) failArchive("无法识别 ZIP 目录尾记录");

    let entryCount = tail.readUInt16LE(eocdOffset + 10);
    let cdSize = tail.readUInt32LE(eocdOffset + 12);
    let cdOffset = tail.readUInt32LE(eocdOffset + 16);

    const eocdAbsOffset = tailBaseOffset + eocdOffset;
    if (eocdAbsOffset >= 20) {
      const locBuf = Buffer.alloc(20);
      await fh.read(locBuf, 0, 20, eocdAbsOffset - 20);
      if (locBuf.readUInt32LE(0) === 0x07064b50) {
        const z64EocdOffset = Number(locBuf.readBigUInt64LE(8));
        if (z64EocdOffset < 0 || z64EocdOffset + 56 > stat.size) failArchive("ZIP64 目录尾偏移无效");
        const z64Buf = Buffer.alloc(56);
        await fh.read(z64Buf, 0, 56, z64EocdOffset);
        if (z64Buf.readUInt32LE(0) !== 0x06064b50) failArchive("ZIP64 目录尾签名无效");
        entryCount = Number(z64Buf.readBigUInt64LE(32));
        cdSize = Number(z64Buf.readBigUInt64LE(40));
        cdOffset = Number(z64Buf.readBigUInt64LE(48));
      }
    }

    if (entryCount > MAX_FILES || cdSize > MAX_CENTRAL_DIR_BYTES || cdOffset + cdSize > stat.size) {
      failArchive();
    }

    const cdBuf = Buffer.alloc(cdSize);
    await fh.read(cdBuf, 0, cdSize, cdOffset);

    let pos = 0;
    let totalExtracted = 0;
    let hasProjectDb = false;
    const seen = new Set<string>();

    for (let i = 0; i < entryCount; i++) {
      if (pos + 46 > cdBuf.length || cdBuf.readUInt32LE(pos) !== 0x02014b50) failArchive();
      const method = cdBuf.readUInt16LE(pos + 10);
      const expectedCrc = cdBuf.readUInt32LE(pos + 16);
      const rawCompSize = cdBuf.readUInt32LE(pos + 20);
      const rawUncompSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const rawLocalOffset = cdBuf.readUInt32LE(pos + 42);
      if (pos + 46 + nameLen + extraLen + commentLen > cdBuf.length) failArchive();
      const rawName = cdBuf.subarray(pos + 46, pos + 46 + nameLen);
      const extraBuf = cdBuf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
      pos += 46 + nameLen + extraLen + commentLen;

      const z64 = parseZip64ExtraField(
        extraBuf,
        rawUncompSize === UINT32_MAX,
        rawCompSize === UINT32_MAX,
        rawLocalOffset === UINT32_MAX,
      );
      const compSize = rawCompSize === UINT32_MAX ? (z64.compSize ?? -1) : rawCompSize;
      const uncompSize = rawUncompSize === UINT32_MAX ? (z64.uncompSize ?? -1) : rawUncompSize;
      const localOffset = rawLocalOffset === UINT32_MAX ? (z64.localOffset ?? -1) : rawLocalOffset;
      if (compSize < 0 || uncompSize < 0 || localOffset < 0) failArchive("ZIP64 扩展字段缺失");

      const name = utf8.decode(rawName);
      if (name.endsWith("/")) continue;
      const parts = sanitizeArchiveEntryName(name);
      const key = normalizedKey(name);
      if (seen.has(key)) failArchive("ZIP 内包含重复路径");
      seen.add(key);

      if (parts.join("/") === "project.db") hasProjectDb = true;
      totalExtracted += uncompSize;
      if (totalExtracted > MAX_ARCHIVE_BYTES) failArchive("ZIP 解压体积超出上限");

      const lh = Buffer.alloc(30);
      await fh.read(lh, 0, 30, localOffset);
      if (lh.readUInt32LE(0) !== 0x04034b50) failArchive();
      const lhNameLen = lh.readUInt16LE(26);
      const lhExtraLen = lh.readUInt16LE(28);
      const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
      if (dataStart + compSize > stat.size) failArchive();

      const targetFile = path.join(stageDir, ...parts);
      await mkdir(path.dirname(targetFile), { recursive: true });

      if (method === 0) {
        if (compSize !== uncompSize) failArchive("ZIP STORE 长度不一致");
        const outFh = await open(targetFile, "wx", 0o600);
        let actualCrc = 0;
        let remaining = compSize;
        let readPos = dataStart;
        const chunkBuf = Buffer.alloc(Math.min(STREAM_CHUNK_BYTES, Math.max(1, compSize)));
        try {
          while (remaining > 0) {
            const toRead = Math.min(chunkBuf.length, remaining);
            const { bytesRead } = await fh.read(chunkBuf, 0, toRead, readPos);
            if (bytesRead <= 0) failArchive("ZIP 文件数据意外截断");
            const slice = chunkBuf.subarray(0, bytesRead);
            actualCrc = crc32(slice, actualCrc) >>> 0;
            await outFh.write(slice, 0, bytesRead);
            remaining -= bytesRead;
            readPos += bytesRead;
          }
        } finally {
          await outFh.close();
        }
        if ((actualCrc >>> 0) !== expectedCrc) failArchive("ZIP 文件校验和不匹配");
      } else if (method === 8) {
        const compBuf = Buffer.alloc(compSize);
        if (compSize > 0) await fh.read(compBuf, 0, compSize, dataStart);
        let inflatedBytes = 0;
        let actualCrc = 0;
        const outFh = await open(targetFile, "wx", 0o600);
        try {
          const inflate = createInflateRaw();
          await pipeline(Readable.from([compBuf]), inflate, async function (source) {
            for await (const chunk of source) {
              const buf = Buffer.from(chunk as Uint8Array);
              inflatedBytes += buf.length;
              if (inflatedBytes > uncompSize || inflatedBytes > MAX_ARCHIVE_BYTES) {
                failArchive("ZIP 解压数据超出声明体积或安全上限");
              }
              actualCrc = crc32(buf, actualCrc) >>> 0;
              await outFh.write(buf, 0, buf.length);
            }
          });
        } finally {
          await outFh.close();
        }
        if (inflatedBytes !== uncompSize || (actualCrc >>> 0) !== expectedCrc) {
          failArchive("ZIP 文件校验和不匹配");
        }
      } else {
        failArchive("不支持的 ZIP 压缩方式");
      }
    }

    if (!hasProjectDb) failArchive("该备份包不包含有效的 project.db");
    await mkdir(destinationDir, { recursive: true });
    for (const item of await readdir(stageDir)) {
      await copyFileOrDir(path.join(stageDir, item), path.join(destinationDir, item));
    }
  } finally {
    await fh.close();
    await rm(stageDir, { recursive: true, force: true });
  }
}

async function copyFileOrDir(src: string, dst: string): Promise<void> {
  const stat = await lstat(src);
  if (stat.isDirectory()) {
    await mkdir(dst, { recursive: true });
    for (const child of await readdir(src)) {
      await copyFileOrDir(path.join(src, child), path.join(dst, child));
    }
  } else {
    await mkdir(path.dirname(dst), { recursive: true });
    await copyFile(src, dst);
  }
}
