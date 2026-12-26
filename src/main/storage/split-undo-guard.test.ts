import { applyMcpChange, proposeMcpChange } from "../mcp/mcp-change-review";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "./project-store";
import { splitShotAtTimeInDb, unsplitShotInDb } from "./shot-timeline-ops";

for (const change of ["bgm", "episode-subtitles", "both", "mcp", "job", "front", "back", "new-arrival", "candidate-edit", "cross-episode",
  "missing", "wrong-project", "swapped", "same-id", "legacy", "snapshot", "linked", "unrelated", "normal"]) {
  it("split undo protects " + change, () => {
    const root = mkdtempSync(path.join(tmpdir(), "r09-"));
    const store = new ProjectStore(root);
    try {
      const ws = store.createProject({ name: "拆镜", aspectRatio: "16:9" });
      const projectId = ws.project.id, shotId = ws.shots[0]!.id;
      const bgm = '[ { "id":"cue1", "assetId":"track", "startShotIndex":0, "endShotIndex":0 } ]';
      let originals: unknown[] = [];
      const split = store.withProjectDb(projectId, db => {
        db.run("UPDATE shots SET title='old',duration_sec=4,trim_out_sec=4 WHERE id=?", shotId);
        db.run("INSERT INTO takes(id,shot_id,kind,version_number,media_path,created_at) VALUES('v1',?,'video',1,'assets/mock.mp4','t')", shotId);
        db.run("UPDATE episodes SET bgm_cues_json=?", bgm);
        originals = db.all("SELECT * FROM takes ORDER BY id");
        return splitShotAtTimeInDb(db, { projectId, shotId, splitOffsetSec: 2 });
      });
      const input = JSON.parse(JSON.stringify({ projectId, ...split }));
      const b = split.secondShotId;
      if (change === "front" || change === "both") store.updateShot({projectId, shotId, title:"revised-A"});
      if (change === "back" || change === "both") store.updateShot({projectId, shotId:b, title:"revised-B"});
      if (change === "mcp") {
        const proposal = proposeMcpChange(store,projectId,"offline","shot",{projectId,shotId:b,subtitle:"已确认的改稿"});
        applyMcpChange(store,projectId,"offline",proposal.id);
        expect(store.openProject(projectId).shots.find(s=>s.id===b)?.subtitle).toBe("已确认的改稿");
      }
      store.closeAll();
      store.withProjectDb(projectId, db => {
        if (change === "both" || change === "new-arrival") db.run(
          "INSERT INTO takes(id,shot_id,kind,version_number,media_path,created_at) VALUES('new-arrival',?,'video',2,'assets/new.mp4','later')", b);
        if (change === "bgm") db.run("UPDATE episodes SET bgm_cues_json='[] '");
        if (change === "episode-subtitles") db.run("UPDATE episodes SET subtitle_cues_json='[{}]'");
        if (change === "job") db.run(
          "INSERT INTO jobs(id,project_id,shot_id,kind,status,idempotency_key,input_sha256,created_at,updated_at) VALUES('pending',?,?,'video','running','key','hash','t','t')",projectId,b);
        if (change === "candidate-edit") db.run("UPDATE takes SET prompt_snapshot='revised' WHERE shot_id=?", b);
        if (change === "linked") db.run("INSERT INTO dialogue_adaptation_approvals VALUES(?,?,?,?)", b,"proposal","digest","now");
        if (change === "cross-episode" || change === "unrelated") {
          db.run("INSERT INTO episodes(id,project_id,order_index,title,updated_at) VALUES('other',?,9,'other','t')",projectId);
          if (change === "cross-episode") db.run("UPDATE shots SET episode_id='other' WHERE id=?", b);
        }
        if (change === "missing") db.run("DELETE FROM shots WHERE id=?", b);
        if (change === "wrong-project") input.projectId = "different";
        if (change === "swapped") [input.firstShotId,input.secondShotId] = [b,shotId];
        if (change === "same-id") input.secondShotId = shotId;
        if (change === "legacy") delete input.snapshot.postSplitDigest;
        if (change === "snapshot") input.snapshot.title = "tampered";
        const rows = () => ["shots","takes","episodes","jobs","dialogue_adaptation_approvals"].map(t=>db.all("SELECT * FROM "+t+" ORDER BY rowid"));
        const undo = () => unsplitShotInDb(db,input);
        if (change === "normal" || change === "unrelated") {
          undo();
          expect(db.get("SELECT bgm_cues_json FROM episodes WHERE id=?", input.snapshot.episodeId)).toEqual({ bgm_cues_json: bgm });
          expect(db.all("SELECT id,title FROM shots")).toEqual([{ id:shotId,title:"old" }]);
          expect(db.all("SELECT * FROM takes ORDER BY id")).toEqual(originals);
          const scene = db.get("SELECT scene_id FROM shots WHERE id=?", shotId);
          const redo = splitShotAtTimeInDb(db, { projectId, shotId, splitOffsetSec: 2 });
          expect(redo.secondShotId).not.toBe(b);
          const track = db.get<{ bgm_cues_json: string }>("SELECT bgm_cues_json FROM episodes WHERE id=?", input.snapshot.episodeId);
          expect(JSON.parse(track!.bgm_cues_json)[0]).toMatchObject({ id: "cue1", endShotIndex: 1 });
          expect(db.get("SELECT scene_id FROM shots WHERE id=?", redo.secondShotId)).toEqual(scene);
          expect(undo).toThrow(/撤销拆镜/);
          unsplitShotInDb(db, { projectId, ...redo });
          expect(db.get("SELECT bgm_cues_json FROM episodes WHERE id=?", input.snapshot.episodeId)).toEqual({ bgm_cues_json: bgm });
          expect(db.all("SELECT * FROM takes ORDER BY id")).toEqual(originals);
          expect(db.get("SELECT scene_id FROM shots WHERE id=?", shotId)).toEqual(scene);
        }
        const before = rows();
        if (change === "wrong-project") {
          expect(undo).toThrow("目标镜头不存在或不属于当前作品。");
        } else {
          expect(undo).toThrow(/撤销拆镜/);
        }
        expect(rows()).toEqual(before);
      });
    } finally { store.closeAll(); rmSync(root,{recursive:true,force:true}); }
  });
}
