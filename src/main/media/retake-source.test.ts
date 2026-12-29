import { mkdtempSync, mkdirSync, rmSync, writeFileSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { installInkProtection } from "../storage/ink-protection";
import type { ProjectStore } from "../storage/project-store";
import { openSqlite, type SqliteDriver } from "../storage/sqlite-driver";
import { bindRetakeSource, guardLegacyPatch } from "./retake-source";
import { guardSegmentSource } from "./segment-source";

const shot = { id:"s", episodeId:"e", selectedVideoTakeId:"base", updatedAt:"v1" } as Shot;
const base = { id:"base", shotId:"s", kind:"video", mediaPath:"assets/base.mp4" } as Take;
let dir: string, file: string, db: SqliteDriver, state: ProjectWorkspace, projects: ProjectStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aivora-retake-source-"));
  mkdirSync(join(dir, "assets"));
  file = join(dir, "assets", "patch.mp4");
  writeFileSync(file, "patch");
  writeFileSync(join(dir, base.mediaPath), "base");
  db = openSqlite(":memory:");
  installInkProtection(db);
  db.exec("CREATE TABLE candidate_video_reviews (project_id TEXT, media_sha256 TEXT, failed INTEGER)");
  state = {dirPath:dir, project:{id:"p"}, shots:[shot], takes:[base]} as ProjectWorkspace;
  projects = { openProject: () => state,
    withProjectDb: (_id:string, fn: (db:SqliteDriver) => unknown) => fn(db) } as unknown as ProjectStore;
});
afterEach(() => { db.close(); rmSync(dir, {recursive:true, force:true}); });

it.each(["legacy", "picker"])("checks source identity before and after a %s splice", route => {
  const open = () => route === "picker" ? bindRetakeSource(projects, state, shot, base, {file})
    : guardLegacyPatch(projects, state, file);
  const pending = open();
  pending.verify();
  const legacy = {...base, id:"old", rejected:true, mediaPath:"assets/patch.mp4"};
  state.takes.push(legacy);
  expect(open).toThrow(/作品内/);
  expect(pending.verify).toThrow(/作品内/);
  legacy.mediaPath = "assets/other.mp4";
  linkSync(file, join(dir, legacy.mediaPath));
  expect(open).toThrow(/作品内/);
  state.takes.pop();
  const digest = sha256FileSyncChunked(file).toUpperCase();
  db.run("INSERT INTO take_ink_protection VALUES ('old','s',?,'{}')", digest);
  expect(pending.verify).toThrow(/保护/);
  db.run("DELETE FROM take_ink_protection");
  db.run("INSERT INTO candidate_video_reviews VALUES ('p',?,1)", digest);
  expect(open).toThrow(/退回/);
  expect(pending.verify).toThrow(/退回/);
});

it("does not reuse old file approval after an in-place change", () => {
  const patch = guardLegacyPatch(projects, state, file);
  writeFileSync(file, "different");
  expect(patch.verify).toThrow(/状态已变/);
});

it("keeps legacy unselected returns after a switch but never inherits a failed base", () => {
  const path = join(dir,base.mediaPath);
  const current = guardSegmentSource(projects,state,shot,base,path);
  const legacy = guardSegmentSource(projects,state,shot,base,path,false);
  const replacement = {...base,id:"replacement"};
  state.takes = [base,replacement];
  state.shots = [{...shot,selectedVideoTakeId:replacement.id,updatedAt:"v2"}];
  expect(current).toThrow(/更换/);
  expect(legacy).not.toThrow();
  const failed = {...base,candidateReview:{ projectId:"p",episodeId:"e",shotId:"s",takeId:"base",
    mediaSha256:sha256FileSyncChunked(path),blocked:true,revision:1 }};
  state.takes = [failed,replacement];
  expect(legacy).toThrow(/退回/);
  state.shots = [shot];
  expect(() => guardSegmentSource(projects,state,shot,failed,path,false)).toThrow(/退回/);
  expect(() => guardSegmentSource(projects,state,shot,failed,path)).toThrow(/退回/);
});
