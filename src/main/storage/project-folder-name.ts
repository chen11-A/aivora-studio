import { randomUUID } from "node:crypto";

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function safeFolderSegment(name: string): string {
  const cleaned = Array.from(name.normalize("NFC"), (ch) => (ch.charCodeAt(0) < 32 ? "_" : ch)).join("")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim()
    .slice(0, 64);
  if (!cleaned || WINDOWS_RESERVED.test(cleaned)) return `作品_${randomUUID().slice(0, 6)}`;
  if (cleaned === ".aivora-locks" || /^\.import-[a-f0-9]{8}$/i.test(cleaned) || cleaned.startsWith(".stage-backup-")) return `作品_${cleaned}`;
  return cleaned;
}
