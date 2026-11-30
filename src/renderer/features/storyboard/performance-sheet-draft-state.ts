/**
 * Volatile UI tracker for unsaved single-shot performance sheet edits.
 *
 * Formal copy ("复制给 Flow" / "复制开 Flow") and external pack export MUST
 * always use the persisted `shot.performanceSheet`, never an unsaved draft.
 * When a shot has unsaved performance-sheet edits, all formal outlets prompt
 * the user to save first so the copied/exported text never silently diverges
 * from what the user is editing on screen.
 */

const unsavedPerformanceSheetShotIds = new Set<string>();

export function markPerformanceSheetDraftDirty(shotId: string, dirty: boolean): void {
  if (dirty) {
    unsavedPerformanceSheetShotIds.add(shotId);
  } else {
    unsavedPerformanceSheetShotIds.delete(shotId);
  }
}

export function isPerformanceSheetDraftDirty(shotId: string): boolean {
  return unsavedPerformanceSheetShotIds.has(shotId);
}

export function hasAnyUnsavedPerformanceSheetDraft(shotIds?: string[]): boolean {
  if (!shotIds) return unsavedPerformanceSheetShotIds.size > 0;
  return shotIds.some((id) => unsavedPerformanceSheetShotIds.has(id));
}

export function clearAllUnsavedPerformanceSheetDrafts(): void {
  unsavedPerformanceSheetShotIds.clear();
}

export function guardFormalPerformanceSheetCopy(opts: {
  dirty: boolean;
  hasSavedSheet: boolean;
  isPersistedStale: boolean;
}): { allowed: true } | { allowed: false; reason: string } {
  if (opts.dirty) {
    return {
      allowed: false,
      reason: opts.hasSavedSheet
        ? "表演单有未保存修改，请先点「保存表演单」后再复制（仅试测可用「复制草稿」）"
        : "表演单尚未保存，请先点「采纳保存」后再复制（仅试测可用「复制草稿」）",
    };
  }
  if (!opts.hasSavedSheet) {
    return {
      allowed: false,
      reason: "请先点「采纳保存」后再按表演单复制给 Flow",
    };
  }
  if (opts.isPersistedStale) {
    return {
      allowed: false,
      reason: "表演单待复核，请先点「确认继续沿用」或「重新生成」后再按表演单复制",
    };
  }
  return { allowed: true };
}

/**
 * Prevents late/slow AI performance-sheet responses from overwriting another shot
 * (cross-shot race) or overwriting inputs that the user edited while waiting.
 */
export function isPerformanceSheetProposalStale(opts: {
  requestSeq: number;
  latestSeq: number;
  requestShotId: string;
  currentShotId: string;
  requestDigest: string;
  currentDigest: string;
}): boolean {
  if (opts.requestSeq !== opts.latestSeq) return true;
  if (opts.requestShotId !== opts.currentShotId) return true;
  if (opts.requestDigest !== opts.currentDigest) return true;
  return false;
}

/**
 * Persists a performance sheet update ONLY after pending saves flush and `updateShot`
 * resolves from disk. Never clears dirty state or reports success on failure.
 */
export async function persistPerformanceSheetHonest<TShot>(opts: {
  flushPending: () => Promise<boolean>;
  writeShot: () => Promise<TShot>;
}): Promise<{ ok: true; shot: TShot } | { ok: false; message: string }> {
  const flushed = await opts.flushPending();
  if (!flushed) {
    return { ok: false, message: "本地待保存队列写入失败，表演单草稿已保留，请重试保存" };
  }
  try {
    const shot = await opts.writeShot();
    return { ok: true, shot };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "磁盘写入失败";
    return { ok: false, message: `表演单保存失败（${msg}），未写入磁盘；草稿已保留，请重试` };
  }
}

