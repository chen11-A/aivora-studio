import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { LockedGenerationInput } from "../../shared/types/jobs";
import { lockedMediaIntegrityErrors } from "./locked-media-integrity";

it("detects same-path changes independently for first frame, last frame, reference image and video", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-integrity-"));
  try {
    mkdirSync(path.join(root, "assets"));
    const sha = createHash("sha256").update("approved").digest("hex");
    for (const name of ["first.png", "last.png", "ref.png", "motion.mp4"]) writeFileSync(path.join(root, "assets", name), "approved");
    const locked: LockedGenerationInput = { finalPrompt: "", negativePrompt: "", durationSec: 1, aspectRatio: "16:9", speechVoice: "", firstFrameMediaPath: "assets/first.png", firstFrameMediaSha256: sha, lastFrameMediaPath: "assets/last.png", lastFrameMediaSha256: sha, referenceVideoMediaPath: "assets/motion.mp4", referenceVideoMediaSha256: sha, referenceMediaPath: "assets/ref.png", referenceMediaSha256: sha, referenceItems: [] };
    expect(lockedMediaIntegrityErrors(root, locked)).toEqual([]);
    for (const name of ["first.png", "last.png", "ref.png", "motion.mp4"]) {
      writeFileSync(path.join(root, "assets", name), "changed");
      expect(lockedMediaIntegrityErrors(root, locked)).toHaveLength(1);
      writeFileSync(path.join(root, "assets", name), "approved");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
