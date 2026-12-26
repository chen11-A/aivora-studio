import { randomUUID } from "node:crypto";

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;
export function isInternalWorkspaceDir(name: string): boolean {
  return /^(?:\.aivora-locks$|\.import-[a-f0-9]{8}$|\.stage-backup-|\.aivora-(?:unzip|zip)-)/i.test(name);
}

export function safeFolderSegment(name: string): string {
  const cleaned = Array.from(name.normalize("NFC"), (ch) => (ch.charCodeAt(0) < 32 ? "_" : ch)).join("")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim()
    .slice(0, 64)
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/[. ]+$/g, "");
  if (!cleaned || WINDOWS_RESERVED.test(cleaned)) return `作品_${randomUUID().slice(0, 6)}`;
  if (isInternalWorkspaceDir(cleaned)) return `作品_${cleaned}`;
  return cleaned;
}
