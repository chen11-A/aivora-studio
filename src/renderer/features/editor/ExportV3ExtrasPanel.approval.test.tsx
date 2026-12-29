// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { previewTimelineSnapshotKey } from "@shared/preview-timeline";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { ExportV3ExtrasPanel } from "./ExportV3ExtrasPanel";

describe("R40 ExportV3ExtrasPanel auxiliary approval, missing-only retry & UNKNOWN billing guards", () => {
  it("previews the exact translation request, requires confirmation, lists missing cues, and permits missing-only retry without unsafe SRT", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const client = getDesktopClient();
    const ws = await client.openDemoProject();
    const shots = ws.shots.filter((shot) => shot.episodeId === ws.episodes[0]!.id).slice(0, 2);
    const preview = {
      approvalId: "approval",
      kind: "translation" as const,
      provider: "测试服务",
      modelId: "model",
      endpoint: "https://example.test/chat/completions",
      content: "将发送的原文和术语",
      media: "不上传媒体",
      quotedCents: 3,
      costNote: "实际费用未知",
      expiresAt: Date.now() + 60_000,
    };
    const prepare = vi
      .spyOn(client, "prepareAuxiliaryAction")
      .mockResolvedValue({ ok: true, preview });
    const timingSnapshotKey = previewTimelineSnapshotKey(ws, ws.episodes[0]!.id);
    const send = vi
      .spyOn(client, "translateEpisodeSubtitlesV33")
      .mockResolvedValueOnce({
        ok: true,
        message: "缺失一条",
        timingSnapshotKey,
        missingCueIds: ["cue2"],
        cues: [
          {
            cueId: "cue1",
            shotId: shots[0]!.id,
            orderIndex: 0,
            speaker: "甲",
            original: "你好",
            translated: "Hello",
            startSec: 0,
            endSec: 1.25,
          },
          {
            cueId: "cue2",
            shotId: shots[1]!.id,
            orderIndex: 1,
            speaker: "乙",
            original: "再见",
            translated: "",
            startSec: 1.25,
            endSec: 2.5,
          },
        ],
      })
      .mockResolvedValueOnce({
        ok: true,
        message: "补译完成",
        timingSnapshotKey,
        missingCueIds: [],
        cues: [
          {
            cueId: "cue2",
            shotId: shots[1]!.id,
            orderIndex: 1,
            speaker: "乙",
            original: "再见",
            translated: "Goodbye",
            startSec: 1.25,
            endSec: 2.5,
          },
        ],
      });

    const previous = useStudioStore.getState();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        useStudioStore.setState({ workspace: ws });
        root.render(
          <ExportV3ExtrasPanel
            projectId={ws.project.id}
            episodeId={ws.episodes[0]!.id}
            aigcLabeling={false}
            autoRoomTone={false}
            onToggleAigc={() => undefined}
            onToggleRoomTone={() => undefined}
          />,
        );
      });

      const button = (text: string) =>
        [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(text))!;

      await act(async () => button("出海译制字幕").click());
      expect(send).not.toHaveBeenCalled();
      expect(host.textContent).toContain("将发送的原文和术语");
      expect(host.textContent).toContain("example.test");
      expect(host.textContent).toContain("实际费用未知");

      // Editing workspace disables confirmation button (prevents stale approval send)
      const changed = {
        ...ws,
        shots: ws.shots.map((shot, index) => (index === 0 ? { ...shot, dialogue: "已修改" } : shot)),
      };
      await act(async () => useStudioStore.setState({ workspace: changed }));
      expect(button("确认发送").disabled).toBe(true);
      expect(send).not.toHaveBeenCalled();

      // Restoring workspace allows explicit confirmation
      await act(async () => useStudioStore.setState({ workspace: ws }));
      await act(async () => button("确认发送").click());
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ approvalId: "approval", targetLang: "English" }),
      );
      expect(host.textContent).toContain("缺失 1 条");
      expect(host.textContent).toContain("SRT 导出暂不可用");
      expect(host.querySelector('[data-testid="missing-translation-cues"]')?.textContent).toContain(
        "再见",
      );
      expect(button("下载 .srt").disabled).toBe(true);

      // Missing-only retry prepares ONLY cue2, then confirms and enables SRT
      await act(async () => button("补译缺失").click());
      expect(prepare).toHaveBeenLastCalledWith(expect.objectContaining({ cueIds: ["cue2"] }));
      expect(send).toHaveBeenCalledTimes(1);
      await act(async () => button("确认发送").click());
      expect(send).toHaveBeenLastCalledWith(
        expect.objectContaining({ cueIds: ["cue2"], approvalId: "approval" }),
      );
      expect(host.textContent).toContain("已返回 2 条译文");
      expect(button("下载 .srt").disabled).toBe(false);
      expect(host.textContent).toContain("已绑定当前最终时间快照");
    } finally {
      await act(async () => {
        root.unmount();
        useStudioStore.setState(previous);
      });
      host.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("shows stale subtitle and UNKNOWN billing blocks with a manual budget review entry point", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const client = getDesktopClient();
    const ws = await client.openDemoProject();
    const preview = {
      approvalId: "approval",
      kind: "translation" as const,
      provider: "测试",
      modelId: "model",
      endpoint: "https://example.test",
      content: "字幕",
      media: "仅文字",
      quotedCents: 3,
      costNote: "费用未知",
      expiresAt: Date.now() + 60_000,
    };
    vi.spyOn(client, "prepareAuxiliaryAction")
      .mockResolvedValueOnce({
        ok: false,
        message: "整集字幕与当前剪辑不一致，请先核对并重新绑定字幕，再进行翻译。",
      })
      .mockResolvedValueOnce({ ok: true, preview });
    vi.spyOn(client, "translateEpisodeSubtitlesV33").mockResolvedValue({
      ok: false,
      message: "相同参数存在待核实（UNKNOWN）的在途扣费记录",
    });

    const previous = useStudioStore.getState();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        useStudioStore.setState({ workspace: ws });
        root.render(
          <ExportV3ExtrasPanel
            projectId={ws.project.id}
            episodeId={ws.episodes[0]!.id}
            aigcLabeling={false}
            autoRoomTone={false}
            onToggleAigc={() => undefined}
            onToggleRoomTone={() => undefined}
          />,
        );
      });
      const button = (text: string) =>
        [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(text))!;

      await act(async () => button("出海译制字幕").click());
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("字幕与当前剪辑不一致");

      await act(async () => button("出海译制字幕").click());
      await act(async () => button("确认发送").click());
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("费用仍未知");
      expect(button("查看项目预算")).toBeTruthy();
      expect(host.textContent).toContain("不提供自动清账");
    } finally {
      await act(async () => {
        root.unmount();
        useStudioStore.setState(previous);
      });
      host.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
