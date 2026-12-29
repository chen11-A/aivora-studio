export function sessionExpiry(value: unknown): number {
  const seconds = Number(value ?? 3600);
  const expiry = Date.now() + seconds * 1000;
  if (!Number.isSafeInteger(expiry) || seconds <= 0 || value === null || typeof value === "boolean")
    throw new Error("授权有效期无效，请重新登录。");
  return expiry;
}
