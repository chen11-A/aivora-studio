import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { resolvePreviewVisualTake } from "../../shared/media-selection";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import { shotFeedbackConnection, shotFeedbackContext } from "../../shared/shot-feedback-context";
import { feedbackConversationHistory } from "../../shared/types/shot-feedback-ai";
import { OAuthManager } from "../auth/auth-manager";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { saveShotFeedback } from "../storage/shot-feedback";
import { acceptShotFeedbackAiTurn, listShotFeedbackAiTurns } from "../storage/shot-feedback-ai";
import { beginFeedbackAttempt, finishFeedbackAttempt, listFeedbackAttempts, markFeedbackAttemptDispatched, acknowledgeFeedbackAttemptNoCharge } from "../storage/shot-feedback-ai-attempts";
import { DirectorService } from "./director-service";

it("persists associated AI turns across reopen, sends only approved history and atomically records acceptance", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-feedback-conversation-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  const config = new GlobalConfigStore(path.join(root, "config"), { isAvailable: () => true, encryptToBase64: (s) => Buffer.from(s).toString("base64"), decryptFromBase64: (s) => Buffer.from(s, "base64").toString() });
  try {
    const created = projects.createProject({ name: "会话", aspectRatio: "16:9" });
    const shot = created.shots[0]!;
    const next = projects.createShot({ projectId: created.project.id, episodeId: shot.episodeId, sceneId: shot.sceneId });
    const workspace = projects.openProject(created.project.id);
    const selected = workspace.shots.find((item) => item.id === shot.id)!;
    const feedback = await saveShotFeedback(projects, { projectId: created.project.id, shotId: shot.id, text: "信从哪里来？", episodeTimeSec: 1, sourceTimeSec: 1, expectedEpisodeDigest: previewTimelineSnapshotKey(workspace, shot.episodeId), expectedTakeId: resolvePreviewVisualTake(selected, workspace.takes)?.id ?? null });
    const provider = config.saveProvider({ name: "测试", protocol: "openai-chat", baseUrl: "https://example.test", apiKey: "test", models: ["model"], enabled: true });
    const route = { source: "provider" as const, sourceId: provider.id, modelId: "model" };
    config.updateRouting({ script: route, image: null, video: null, tts: null });
    const requests: string[] = [];
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)).messages[1].content);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ answer: "文字证据没有说明信的来历，未知。", proposal: requests.length === 1 ? null : { refinedVisualPrompt: `提案${requests.length}`, suggestedScale: "中景", suggestedCameraMove: "固定", suggestedDurationSec: 4, actionBeats: ["翻页"], keyBeat: true, keyBeatReason: "留言" } }) } }] });
    });
    const director = new DirectorService(projects, config, new OAuthManager(config, async () => undefined), fetcher);
    const common = { projectId: created.project.id, shotId: shot.id };
    const approvedContext = shotFeedbackContext(projects.openProject(common.projectId), shot.id);
    const approvedConnection = shotFeedbackConnection(config.getSnapshot());
    const first = await director.proposeActionPolish({ ...common, feedbackRequest: { feedback: feedback.text, feedbackId: feedback.id, approvedContext, approvedConnection, approvedRoute: route } });
    expect(first.ok).toBe(true);
    expect(first.proposal).toBeUndefined();
    expect(first.answer).toContain("未知");
    expect(first.turnId).toBeTruthy();
    projects.closeAll();
    const saved = listShotFeedbackAiTurns(projects, common.projectId, shot.id);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ feedbackId: feedback.id, question: feedback.text, costStatus: "unknown", acceptedAt: null });
    expect(saved[0]!.answer).toContain("未知");
    expect(saved[0]!.proposal).toBeNull();
    expect(() => acceptShotFeedbackAiTurn(projects, { ...common, turnId: saved[0]!.id })).toThrow(/没有可采纳/);
    expect(projects.openProject(common.projectId).shots.find((item) => item.id === shot.id)?.visualPrompt).toBe(shot.visualPrompt);
    expect(saved[0]!.ledgerId).toBeTruthy();
    const secondRequest = { feedback: "再慢一点", parentId: saved[0]!.id, approvedHistory: feedbackConversationHistory(saved, saved[0]!.id), approvedContext, approvedConnection, approvedRoute: route };
    const tampered = await director.proposeActionPolish({ ...common, feedbackRequest: { ...secondRequest, approvedHistory: "伪造" } });
    expect(tampered.ok).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const second = await director.proposeActionPolish({ ...common, feedbackRequest: secondRequest });
    expect(second.ok).toBe(true);
    expect(requests[1]).toContain("信从哪里来？");
    expect(requests[1]).toContain("文字证据没有说明信的来历");
    expect(listShotFeedbackAiTurns(projects, common.projectId, shot.id)).toHaveLength(2);
    projects.updateShot({ ...common, shotId: next.id, visualPrompt: "邻镜改变" });
    expect(() => acceptShotFeedbackAiTurn(projects, { ...common, turnId: second.proposal!.feedbackTurnId! })).toThrow(/变化/);
    projects.updateShot({ ...common, shotId: next.id, visualPrompt: next.visualPrompt });
    projects.withProjectDb(common.projectId, (db) => db.exec("CREATE TRIGGER fail_feedback_accept BEFORE UPDATE OF accepted_at ON shot_feedback_ai_turns BEGIN SELECT RAISE(ABORT, 'injected acceptance failure'); END"));
    expect(() => acceptShotFeedbackAiTurn(projects, { ...common, turnId: second.proposal!.feedbackTurnId! })).toThrow(/injected acceptance failure/);
    expect(projects.openProject(common.projectId).shots.find((item) => item.id === shot.id)?.visualPrompt).toBe(shot.visualPrompt);
    expect(listShotFeedbackAiTurns(projects, common.projectId, shot.id)[1]!.acceptedAt).toBeNull();
    projects.withProjectDb(common.projectId, (db) => db.exec("DROP TRIGGER fail_feedback_accept"));
    const applied = acceptShotFeedbackAiTurn(projects, { ...common, turnId: second.proposal!.feedbackTurnId! });
    expect(applied.shots.find((item) => item.id === shot.id)?.visualPrompt).toBe("提案2");
    projects.closeAll();
    const reopened = listShotFeedbackAiTurns(projects, common.projectId, shot.id);
    expect(reopened[1]!.acceptedAt).toBeTruthy();
    expect(() => acceptShotFeedbackAiTurn(projects, { ...common, turnId: second.proposal!.feedbackTurnId! })).toThrow(/已采纳/);
  } finally { projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); }
});

it("distinguishes a request stopped before sending from an ambiguous dispatched request", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-feedback-attempt-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  try {
    const ws = projects.createProject({ name: "attempt", aspectRatio: "16:9" }), shotId = ws.shots[0]!.id, projectId = ws.project.id;
    const request = { feedback: "问题", approvedConnection: "endpoint", approvedRoute: { source: "provider", sourceId: "one", modelId: "model" } };
    const first = beginFeedbackAttempt(projects, projectId, shotId, request);
    expect(() => beginFeedbackAttempt(projects, projectId, shotId, request)).toThrow(/正在处理/);
    finishFeedbackAttempt(projects, projectId, first, null);
    expect(listFeedbackAttempts(projects, projectId, shotId)[0]!.status).toBe("not_sent");
    const second = beginFeedbackAttempt(projects, projectId, shotId, request);
    markFeedbackAttemptDispatched(projects, projectId, second);
    expect(() => acknowledgeFeedbackAttemptNoCharge(projects, { projectId, shotId, attemptId: second })).toThrow(/仍在处理/);
    finishFeedbackAttempt(projects, projectId, second, null);
    expect(listFeedbackAttempts(projects, projectId, shotId)[1]!.status).toBe("unknown");
    expect(() => beginFeedbackAttempt(projects, projectId, shotId, request)).toThrow(/费用未知/);
  } finally { projects.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
