// Closing Electron must not depend on removal of a disposable preview cache.
export async function finishLocalShutdown(
  shutdownWorker: () => Promise<void> | undefined,
  removePreview: () => Promise<void> | undefined,
  quit: () => void,
  report: (step: "worker" | "preview", error: unknown) => void,
): Promise<void> {
  try {
    try { await shutdownWorker(); }
    catch (error) { report("worker", error); }
    try { await removePreview(); }
    catch (error) { report("preview", error); }
  } finally {
    quit();
  }
}
