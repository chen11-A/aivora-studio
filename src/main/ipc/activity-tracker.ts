let active = 0;

/** Track the entire lifetime of IPC work, including asynchronous local rendering. */
export function withTrackedActivity<T>(fn: () => T | Promise<T>): T | Promise<T> {
  active++;
  try {
    const result = fn();
    if (result && typeof result === "object" && "then" in result && typeof result.then === "function") {
      return Promise.resolve(result).finally(() => { active--; });
    }
    active--;
    return result;
  } catch (error) { active--; throw error; }
}

export function activeIpcActivityCount(): number { return active; }

export function canRunAssetCleanup(exporting: boolean): boolean {
  return active <= 1 && !exporting;
}
