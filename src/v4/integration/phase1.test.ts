import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createProject, openProject, type ProjectCommand, type ProjectRepository } from "../core";
import { currentAssetCandidates, currentDirectorProposal, type FilmOutline } from "../film";
import { proposeDirector, compileAnimatic } from "../director";
import { importMedia, type MediaTools } from "../media";
import { animaticBasis, renderAnimatic, type AnimaticInput } from "../animatic";
import type { TimelineDocument } from "../timeline";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_V4_FFMPEG ?? "ffmpeg",
  ffprobePath: process.env.AIVORA_V4_FFPROBE ?? "ffprobe",
};
const rate = { num: 30, den: 1 };
const timeline: TimelineDocument = { version: 1, width: 320, height: 180, frameRate: rate, audioMode: "tracks", tracks: [] };
const lines = ["小宁打开门。", "小宁：钥匙在桌上。", "小路拿起钥匙。", "小路：我们走吧。"];
const source = lines.join("\n");
function command(repo: ProjectRepository<TimelineDocument>, command: ProjectCommand<TimelineDocument>) {
  return repo.execute({ command, operationId: randomUUID(), expectedRevision: repo.snapshot().revision });
}
function ffmpeg(args: string[]) {
  return execFileSync(tools.ffmpegPath, ["-hide_banner", "-loglevel", "error", ...args], { maxBuffer: 16 * 1024 * 1024 });
}

describe("Phase 1 integration: source revision, reviewed plan, adopted references and real animatic", () => {
  it("preserves source and selected candidate; captures an old rough cut without applying it to a newer script", async () => {
    const root = mkdtempSync(join(tmpdir(), "aivora-p1-oracle-"));
    const dir = join(root, "project");
    let repo: ProjectRepository<TimelineDocument> | undefined;
    try {
      repo = createProject(dir, { title: "钥匙", scriptText: source, episodes: [{ id: "e1", title: "第一集" }], timeline });
      const outline: FilmOutline = {
        id: "outline", scriptRevision: repo.snapshot().film.scriptRevision,
        entities: [{ id: "ning", kind: "character", name: "小宁" }, { id: "lu", kind: "character", name: "小路" },
          { id: "room", kind: "location", name: "屋内" }, { id: "hall", kind: "location", name: "走廊" }],
        scenes: [{ id: "s1", episodeId: "e1", title: "屋内", locationId: "room" },
          { id: "s2", episodeId: "e1", title: "走廊", locationId: "hall" }],
        beats: lines.map((line, i) => {
          const start = lines.slice(0, i).reduce((n, l) => n + l.length + 1, 0);
          const characterId = i < 2 ? "ning" : "lu";
          return { id: `b${i}`, sceneId: i < 2 ? "s1" : "s2", sourceStart: start, sourceEnd: start + line.length,
            ...(i % 2 ? { kind: "dialogue" as const, text: line.split("：")[1]!, speakerId: characterId }
              : { kind: "action" as const, text: line, characterIds: [characterId] }) };
        }),
      };
      command(repo, { type: "setFilmOutline", outline });
      const png = join(root, "ref.png");
      ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=100x100", "-frames:v", "1", "-c:v", "png", "-threads", "1", png]);
      const asset = await importMedia(png, dir, tools);
      command(repo, { type: "addAsset", asset });
      command(repo, { type: "addAssetCandidate", candidate: {
        id: "ref1", entityId: "ning", assetId: asset.id, role: "face", scriptRevision: outline.scriptRevision, outlineId: outline.id,
      } });
      command(repo, { type: "adoptAssetCandidate", candidateId: "ref1" });
      const proposal = proposeDirector(outline, { id: "p1", frameRate: rate });
      expect(proposal.shots).toHaveLength(4);
      command(repo, { type: "addDirectorProposal", proposal });
      expect(currentDirectorProposal(repo.snapshot().film)).toBeUndefined();
      const adopted = command(repo, { type: "adoptDirectorProposal", proposalId: proposal.id });
      const plan = compileAnimatic(outline, currentDirectorProposal(adopted.film)!, rate);
      expect(plan.cues.at(-1)?.sourceEnd).toBe(source.length);
      expect(plan.cues.filter(c => c.kind === "dialogue").map(c => c.speakerId)).toEqual(["ning", "lu"]);
      expect(plan.evidence).toBe("planned");
      const selected = currentAssetCandidates(adopted.film);
      const input: AnimaticInput = { frameRate: rate, width: 320, height: 180, shots: plan.shots.map((shot, i) => {
        const ref = selected.find(c => proposal.shots[i]!.referenceEntityIds.includes(c.entityId));
        return { shotId: shot.shotId, sceneId: shot.sceneId, durationTick: shot.endTick - shot.startTick,
          ...(ref ? { reference: { assetId: ref.assetId, sha256: asset.sha256 } } : {}),
          dialogue: proposal.shots[i]!.lines.map(({ speakerId, text }) => ({ speakerId, text })) };
      }) };
      const before = animaticBasis(input);
      const path = join(root, "review.mp4");
      let newRevision: number | undefined;
      const render = await renderAnimatic(input, (id) => {
        if (newRevision === undefined) newRevision = command(repo!, { type: "editScript", scriptText: source + "\n小路停下。" }).revision;
        return repo!.resolveAssetPath(id);
      }, path, tools);
      expect(render.basisDigest).toBe(before);
      expect(render.probe.video?.frameCount).toBe(plan.totalFrames);
      expect(render.shots.map(s => s.visual)).toEqual(["reference", "reference", "placeholder", "placeholder"]);
      expect(render.audio).toBe("silent-planned-dialogue");
      expect(repo.snapshot().revision).toBe(newRevision);
      expect(currentDirectorProposal(repo.snapshot().film)).toBeUndefined();
      expect(currentAssetCandidates(repo.snapshot().film)).toEqual([]);
      expect(() => command(repo!, { type: "adoptDirectorProposal", proposalId: proposal.id })).toThrow();
      expect(repo.snapshot().timeline).toEqual(timeline); // rough cut never silently replaces production timeline
      repo.close(); repo = undefined;
      repo = openProject(dir);
      expect(repo.snapshot().project.scriptText).toContain("小路停下。");
      expect(currentDirectorProposal(repo.undo(repo.snapshot().revision, randomUUID()).film)).toEqual(proposal);
      expect(readFileSync(repo.resolveAssetPath(asset.id))).toEqual(readFileSync(png));
    } finally { repo?.close(); rmSync(root, { recursive: true, force: true }); }
  }, 60_000);
});
