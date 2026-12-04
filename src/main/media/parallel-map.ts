import { availableParallelism } from "node:os";
import { MediaProcessAbortedError } from "./ffmpeg-locator";

/**
 * Computes safe FFmpeg segment-encoding worker concurrency based on host CPU cores.
 * Capped at 4 workers so each libx264 instance retains sufficient internal frame threads
 * without spiking memory on large 1080p episodes.
 */
export function resolveSegmentRenderConcurrency(): number {
  const cores = typeof availableParallelism === "function" ? availableParallelism() : 4;
  return Math.min(4, Math.max(1, Math.floor(cores / 2) || 2));
}

/**
 * Executes `worker(item, index)` across `items` with bounded concurrency while returning
 * results in deterministic `[0 .. items.length - 1]` index order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(items.length, Math.floor(concurrency) || 1));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let firstError: unknown = null;

  const runWorker = async (): Promise<void> => {
    while (firstError === null) {
      if (signal?.aborted) {
        firstError = new MediaProcessAbortedError();
        return;
      }
      const current = nextIndex;
      if (current >= items.length) return;
      nextIndex += 1;
      try {
        results[current] = await worker(items[current]!, current);
      } catch (err) {
        if (firstError === null) firstError = err;
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  if (firstError !== null) throw firstError;
  return results;
}
