import { expect, it } from "vitest";
import { TakeSchema } from "../../shared/types/domain";
import { firstInkFrame, type InkProtection } from "../../shared/paper-protection";
import { installInkProtection, putInkProtection, attachInkProtections } from "./ink-protection";
import { openSqlite } from "./sqlite-driver";

it("reopens a structured lock when the display language changes, blocks stale identities", () => {
  const db = openSqlite(":memory:");
  const p: InkProtection = { sourceTakeId:"original", sourceSha:"a".repeat(64), candidateSha:"b".repeat(64),
    fps:24, count:96, start:0, endExclusive:51, origin:"decoded-match" };
  try {
    db.exec("CREATE TABLE takes (id TEXT PRIMARY KEY, shot_id TEXT, media_sha256 TEXT, kind TEXT)");
    db.run("INSERT INTO takes VALUES ('original','s',?,'video'),('candidate','s',?,'video')", p.sourceSha,p.candidateSha);
    installInkProtection(db);
    installInkProtection(db);
    putInkProtection(db,"s",p);
    expect(()=>putInkProtection(db,"other",p)).toThrow();
    expect(()=>putInkProtection(db,"s",{...p,endExclusive:1})).toThrow();
    const take = TakeSchema.parse({id:"candidate",shotId:"s",kind:"video",versionNumber:6,
      mediaPath:"video.mp4",mediaSha256:p.candidateSha,createdAt:"now",providerInfo:"A different display language"});
    attachInkProtections(db,[take]);
    expect(firstInkFrame(take.inkProtection,p.candidateSha)).toBe(51);
    take.mediaSha256 = "c".repeat(64);
    attachInkProtections(db,[take]);
    expect(take.inkProtection).toBeNull();
  } finally { db.close(); }
});
