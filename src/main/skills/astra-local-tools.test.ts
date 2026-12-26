import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { ProjectStore } from "../storage/project-store";
import {
  applyAstraLocalChange,
  listAstraLocalChanges,
  listAstraSuggestionTurns,
  runAstraLocalTool,
  suggestAstraLocalTools,
  undoAstraLocalChange,
  type AstraModelRequestPayload,
} from "./astra-local-tools";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllGlobals();
  while (cleanups.length) cleanups.pop()!();
});

async function createSampleProjectWithVideo() {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) {
    throw new Error(`Bundled ffmpeg required for Astra local tools test: ${ff.message}`);
  }
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v33-astra-"));
  const store = new ProjectStore(path.join(root, "ws"));
  cleanups.push(() => {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  });

  const clipA = path.join(root, "clipA.mp4");
  const clipB = path.join(root, "clipB.mp4");
  for (const [clipPath, color] of [
    [clipA, "0x1e3a5f"],
    [clipB, "0x3b2f4a"],
  ] as const) {
    await runMediaBinary(ff.ffmpegPath, [
      "-hide_banner",
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${color}:s=320x180:d=2.4:r=24`,
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=48000:cl=stereo",
      "-t",
      "2.4",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      clipPath,
    ]);
  }

  const ws = store.createProject({ name: "Astra本地受控测试", aspectRatio: "16:9" });
  const projectId = ws.project.id;
  const epId = ws.episodes[0]!.id;
  const sceneId = ws.scenes[0]!.id;
  const shot1 = ws.shots[0]!;
  const shot2 = store.createShot({ projectId, episodeId: epId, sceneId });

  store.importShotTakeFromPath({
    projectId,
    shotId: shot1.id,
    kind: "video",
    sourceFilePath: clipA,
    durationSec: 2.4,
  });
  store.importShotTakeFromPath({
    projectId,
    shotId: shot2.id,
    kind: "video",
    sourceFilePath: clipB,
    durationSec: 2.4,
  });

  return { root, store, projectId, shot1Id: shot1.id, shot2Id: shot2.id };
}

describe("R46 Astra local tools controlled loop (local fake text model + real FFmpeg + zero network)", () => {
  it("enforces visual privacy boundaries, zero implicit network, per-tool consent, real FFmpeg preview, drift rejection, apply & undo", async () => {
    const { store, projectId, shot1Id } = await createSampleProjectWithVideo();

    // Prove zero implicit outbound network throughout the entire loop
    const fetchSpy = vi.fn(() => {
      throw new Error("Implicit outbound network call is forbidden in Astra local tools!");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const observedPayloads: AstraModelRequestPayload[] = [];
    const fakeTextModel = vi.fn(async (payload: AstraModelRequestPayload) => {
      observedPayloads.push(payload);
      return JSON.stringify({
        answer: "已按文字描述建议裁切、调速、加字幕、关键帧检查与预览。",
        localTools: [
          { kind: "read_current_shot" },
          { kind: "show_keyframe", edge: "first" },
          { kind: "preview_cut", trimInSec: 0.2, trimOutSec: 1.6 },
          { kind: "adjust_speed", playbackRate: 1.5 },
          { kind: "add_subtitle", subtitle: "窗外雨声渐起" },
          { kind: "render_preview", scope: "shot" },
        ],
      });
    });

    // 1. Visual privacy boundary: unconsented still/video access MUST be rejected before model invocation
    await expect(
      suggestAstraLocalTools(
        store,
        {
          projectId,
          shotId: shot1Id,
          instruction: "看看画面",
          mediaAccessMode: "authorized_still_frames",
          visualConsentGranted: false,
        },
        { localTextModel: fakeTextModel },
      ),
    ).rejects.toThrow(/未授权视觉访问/);
    expect(fakeTextModel).not.toHaveBeenCalled();

    // 2. Default description_only sends 0 images & 0 videos to local fake text model
    const turn = await suggestAstraLocalTools(
      store,
      {
        projectId,
        shotId: shot1Id,
        instruction: "帮我试排裁切、调速和加字幕",
      },
      { localTextModel: fakeTextModel },
    );
    expect(fakeTextModel).toHaveBeenCalledTimes(1);
    expect(observedPayloads[0]!.accessMode).toBe("description_only");
    expect(observedPayloads[0]!.images).toEqual([]);
    expect(observedPayloads[0]!.videos).toEqual([]);
    expect(turn.outboundAudit.sentImageCount).toBe(0);
    expect(turn.outboundAudit.sentVideoCount).toBe(0);
    expect(turn.outboundAudit.outboundNetworkUsed).toBe(false);
    expect(turn.tools).toHaveLength(6);
    expect(listAstraSuggestionTurns(store, { projectId, shotId: shot1Id })).toHaveLength(1);

    // 3. Per-tool consent enforcement: consentGranted=false MUST be rejected
    await expect(
      runAstraLocalTool(store, {
        projectId,
        shotId: shot1Id,
        turnId: turn.id,
        toolIndex: 0,
        consentGranted: false,
      }),
    ).rejects.toThrow(/单独明确同意/);

    // 4. Read-only tools with consent: read_current_shot + show_keyframe + render_preview
    const readRes = await runAstraLocalTool(store, {
      projectId,
      shotId: shot1Id,
      turnId: turn.id,
      toolIndex: 0,
      consentGranted: true,
    });
    expect(readRes.kind).toBe("read_current_shot");
    expect(readRes.text).toContain("Astra本地受控测试");

    const frameRes = await runAstraLocalTool(store, {
      projectId,
      shotId: shot1Id,
      turnId: turn.id,
      toolIndex: 1,
      consentGranted: true,
    });
    expect(frameRes.kind).toBe("show_keyframe");
    expect(frameRes.mediaPath).toBeTruthy();
    const wsDir = store.openProject(projectId).dirPath;
    expect(existsSync(path.join(wsDir, frameRes.mediaPath!))).toBe(true);

    const previewOnlyRes = await runAstraLocalTool(store, {
      projectId,
      shotId: shot1Id,
      turnId: turn.id,
      toolIndex: 5,
      consentGranted: true,
    });
    expect(previewOnlyRes.kind).toBe("render_preview");
    expect(previewOnlyRes.mediaPath).toBeTruthy();
    expect(existsSync(path.join(wsDir, previewOnlyRes.mediaPath!))).toBe(true);

    // 5. Mutating tool: preview_cut -> real FFmpeg preview, does NOT mutate project yet
    const origShot = store.openProject(projectId).shots.find((s) => s.id === shot1Id)!;
    const cutPreview = await runAstraLocalTool(store, {
      projectId,
      shotId: shot1Id,
      turnId: turn.id,
      toolIndex: 2,
      consentGranted: true,
    });
    expect(cutPreview.kind).toBe("preview_cut");
    expect(cutPreview.approvalId).toBeTruthy();
    expect(cutPreview.mediaPath).toBeTruthy();
    expect(existsSync(path.join(wsDir, cutPreview.mediaPath!))).toBe(true);
    expect(cutPreview.diff?.length).toBeGreaterThan(0);
    // DB still untouched prior to explicit adopt!
    const beforeAdoptShot = store.openProject(projectId).shots.find((s) => s.id === shot1Id)!;
    expect(beforeAdoptShot.trimInSec).toBe(origShot.trimInSec);
    expect(beforeAdoptShot.trimOutSec).toBe(origShot.trimOutSec);

    // Apply cut, verify change persisted & listed, then undo and verify exact restoration
    const appliedCut = applyAstraLocalChange(store, {
      projectId,
      shotId: shot1Id,
      turnId: turn.id,
      approvalId: cutPreview.approvalId!,
    });
    const afterCut = appliedCut.workspace.shots.find((s) => s.id === shot1Id)!;
    expect(afterCut.trimInSec).toBeCloseTo(0.2, 2);
    expect(afterCut.trimOutSec).toBeCloseTo(1.6, 2);
    expect(listAstraLocalChanges(store, { projectId, turnId: turn.id })).toHaveLength(1);

    const afterUndoCut = undoAstraLocalChange(store, {
      projectId,
      turnId: turn.id,
      changeId: appliedCut.changeId,
    });
    const restoredAfterCut = afterUndoCut.shots.find((s) => s.id === shot1Id)!;
    expect(restoredAfterCut.trimInSec).toBe(origShot.trimInSec);
    expect(restoredAfterCut.trimOutSec).toBe(origShot.trimOutSec);

    // 6. Mutating tool: adjust_speed -> preview -> apply -> undo
    const speedPreview = await runAstraLocalTool(store, {
      projectId,
      shotId: shot1Id,
      turnId: turn.id,
      toolIndex: 3,
      consentGranted: true,
    });
    expect(speedPreview.approvalId).toBeTruthy();
    expect(existsSync(path.join(wsDir, speedPreview.mediaPath!))).toBe(true);
    const appliedSpeed = applyAstraLocalChange(store, {
      projectId,
      shotId: shot1Id,
      turnId: turn.id,
      approvalId: speedPreview.approvalId!,
    });
    expect(appliedSpeed.workspace.shots.find((s) => s.id === shot1Id)!.playbackRate).toBe(1.5);
    const afterUndoSpeed = undoAstraLocalChange(store, {
      projectId,
      turnId: turn.id,
      changeId: appliedSpeed.changeId,
    });
    expect(afterUndoSpeed.shots.find((s) => s.id === shot1Id)!.playbackRate ?? 1).toBe(
      origShot.playbackRate ?? 1,
    );

    // 7. Mutating tool: add_subtitle -> preview -> drift rejection test -> re-preview -> apply -> undo
    const staleSubPreview = await runAstraLocalTool(store, {
      projectId,
      shotId: shot1Id,
      turnId: turn.id,
      toolIndex: 4,
      consentGranted: true,
    });
    // Modify shot title directly after preview -> drift check must reject stale approvalId!
    store.updateShot({ projectId, shotId: shot1Id, title: "漂移后的镜头名" });
    expect(() =>
      applyAstraLocalChange(store, {
        projectId,
        shotId: shot1Id,
        turnId: turn.id,
        approvalId: staleSubPreview.approvalId!,
      }),
    ).toThrow(/已变化/);

    // Fresh turn after title change -> add_subtitle apply & undo
    const turn2 = await suggestAstraLocalTools(
      store,
      {
        projectId,
        shotId: shot1Id,
        instruction: "加字幕「窗外雨声渐起」",
      },
      { localTextModel: fakeTextModel },
    );
    const subPreview = await runAstraLocalTool(store, {
      projectId,
      shotId: shot1Id,
      turnId: turn2.id,
      toolIndex: 4,
      consentGranted: true,
    });
    expect(existsSync(path.join(wsDir, subPreview.mediaPath!))).toBe(true);
    const appliedSub = applyAstraLocalChange(store, {
      projectId,
      shotId: shot1Id,
      turnId: turn2.id,
      approvalId: subPreview.approvalId!,
    });
    expect(appliedSub.workspace.shots.find((s) => s.id === shot1Id)!.subtitle).toBe("窗外雨声渐起");
    const afterUndoSub = undoAstraLocalChange(store, {
      projectId,
      turnId: turn2.id,
      changeId: appliedSub.changeId,
    });
    expect(afterUndoSub.shots.find((s) => s.id === shot1Id)!.subtitle).toBe(origShot.subtitle);

    // 8. Explicit authorized_full_video mode records locally prepared video SHA256 transparently
    const videoAuthTurn = await suggestAstraLocalTools(
      store,
      {
        projectId,
        shotId: shot1Id,
        instruction: "授权读取整段视频",
        mediaAccessMode: "authorized_full_video",
        visualConsentGranted: true,
      },
      { localTextModel: fakeTextModel },
    );
    expect(videoAuthTurn.outboundAudit.accessMode).toBe("authorized_full_video");
    expect(videoAuthTurn.outboundAudit.sentVideoCount).toBe(0);
    expect(videoAuthTurn.outboundAudit.sentTextBytes).toBe(0);
    expect(videoAuthTurn.outboundAudit.preparedMediaSha256s).toHaveLength(1);
    expect(videoAuthTurn.outboundAudit.sentImageCount).toBe(0);
    expect(videoAuthTurn.outboundAudit.sentMediaSha256s).toHaveLength(0);

    // Zero outbound network calls across the entire test!
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 45_000);
});
