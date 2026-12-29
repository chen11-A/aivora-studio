import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { UpdateAssetInput, UpdateShotInput } from "../../shared/types/domain";
import { rowToAsset, updateAssetInDb } from "./media-import";
import { readShotByIdFromDb } from "./project-reader";
import { updateShotInDb } from "./shot-mutations";
import type { SqliteDriver } from "./sqlite-driver";

export type GuardedEdit<T> = T & { expectedFields?: Record<string, unknown> };

// Check only dirty fields. A newer edit to a different field can safely coexist.
// Checking values also detects two changes during the same timestamp tick.
function assertUnchanged(input: GuardedEdit<object>, row: object) {
  const expected = z.record(z.unknown()).parse(input.expectedFields);
  const changed = Object.keys(expected).filter(key => {
    const empty = key === "locked" ? false : null;
    const current = Reflect.get(row, key) ?? empty;
    return !isDeepStrictEqual(current, expected[key] ?? empty) &&
      !(Object.hasOwn(input, key) && isDeepStrictEqual(current, Reflect.get(input, key)));
  });
  if (changed.length) throw new Error(
    "其他操作已更改字段 " + changed.join("、") + "，已阻止覆盖。请复制本地草稿，重新读取后再编辑。",
  );
}

export function saveShotEdit(db: SqliteDriver, input: GuardedEdit<UpdateShotInput>) {
  return db.transaction(() => {
    if (input.expectedFields !== undefined) {
      const row = readShotByIdFromDb(db, input.shotId);
      if (!row) throw new Error("镜头不存在");
      assertUnchanged(input, row);
    }
    const updated = readShotByIdFromDb(db, updateShotInDb(db, input));
    if (!updated) throw new Error("镜头保存后读取失败");
    return updated;
  });
}

export function saveAssetEdit(db: SqliteDriver, input: GuardedEdit<UpdateAssetInput>) {
  return db.transaction(() => {
    if (input.expectedFields !== undefined) {
      const row = db.get("SELECT * FROM assets WHERE id=? AND project_id=?", input.assetId, input.projectId);
      if (!row) throw new Error("资产不存在");
      assertUnchanged(input, rowToAsset(row));
    }
    return updateAssetInDb(db, input);
  });
}
