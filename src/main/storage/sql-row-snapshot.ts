import type { SqlParam } from "./sqlite-driver";

type Encoded = { __aivoraSqlBlob: string } | { __aivoraSqlBigint: string };
export type SqlSnapshotRow = Record<string, string | number | null | Encoded>;

export function encodeSqlRow(row: Record<string, SqlParam>): SqlSnapshotRow {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
    typeof value === "bigint" ? { __aivoraSqlBigint: value.toString() }
      : ArrayBuffer.isView(value) ? { __aivoraSqlBlob: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") } : value]));
}
export function decodeSqlSnapshotValue(value: SqlSnapshotRow[string]): SqlParam {
  if (value && typeof value === "object") {
    if ("__aivoraSqlBlob" in value) return Buffer.from(value.__aivoraSqlBlob, "base64");
    if ("__aivoraSqlBigint" in value) return BigInt(value.__aivoraSqlBigint);
    throw new Error("撤销快照中的数据库值无法安全还原。");
  }
  return value;
}
