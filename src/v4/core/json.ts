/**
 * Normalize plain JSON before persistence/fingerprinting.
 * Sorting object keys makes a retry independent of property insertion order.
 * Never silently coerce a non-JSON value to null or drop a function.
 */
export function canonicalJson(input: unknown): string {
  const seen = new Set<object>();
  function normalize(value: unknown): unknown {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value !== "object" || value === null || seen.has(value)) {
      throw new Error("工程数据必须是有限的 JSON 值，且不能循环引用。");
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) return Array.from(value, normalize);
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new Error("工程数据必须是普通 JSON 对象。");
      }
      return Object.fromEntries(
        Object.entries(value)
          .filter(([, item]) => item !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, item]) => [key, normalize(item)]),
      );
    } finally {
      seen.delete(value);
    }
  }
  return JSON.stringify(normalize(input));
}

export function detached<T>(input: T): T {
  return JSON.parse(canonicalJson(input)) as T;
}
