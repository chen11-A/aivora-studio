import { resolveShotTrimWindow } from "../../shared/media-selection";
import type { SqliteDriver } from "./sqlite-driver";

export function assertStoredTakeCoverage(db: SqliteDriver, shotId: string, mediaPath: string, durationSec: number | null): void {
  if (!/\.(mp4|mov|m4v|webm|mkv)$/i.test(mediaPath)) return;
  const shot = db.get<{ duration_sec: number; trim_in_sec: number; trim_out_sec: number }>("SELECT duration_sec, trim_in_sec, trim_out_sec FROM shots WHERE id = ?", shotId);
  if (!shot) throw new Error("镜头不存在。");
  const required = resolveShotTrimWindow({ durationSec: shot.duration_sec, trimInSec: shot.trim_in_sec, trimOutSec: shot.trim_out_sec }).trimOutSec;
  if (durationSec === null || !Number.isFinite(durationSec) || durationSec + 0.05 < required) throw new Error("候选画面时长未知或短于当前源出点，请明确调整剪点或补拍。");
}
