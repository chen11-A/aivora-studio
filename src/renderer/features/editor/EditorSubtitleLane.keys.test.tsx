// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { EditorSubtitleLane } from "./EditorSubtitleLane";

it.each([true, false])("adjusts both edges locally with the keyboard, episode=%s", async episode => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("section");
  const root = createRoot(host);
  const update = vi.fn();
  const outer = vi.fn();
  const cue = { id: "cue", startSec: 0, endSec: 4, text: "字幕" };
  const props = {
    segments: [{ startSec: 0, endSec: 4, durationSec: 4, shot: {
      id: "shot", title: "镜", subtitle: cue.text, dialogue: "", dialogueCues: [cue],
    } }],
    layouts: [{ startSec: 0, endSec: 4, startX: 0, width: 400 }],
    pxPerSec: 100,
    episodeSubtitleCues: episode ? [cue] : [],
    onUpdateEpisodeSubtitleCues: update,
    onUpdateShotSubtitleCues: update,
  } as unknown as React.ComponentProps<typeof EditorSubtitleLane>;
  try {
    await React.act(async () => root.render(<div onKeyDown={outer}><EditorSubtitleLane {...props} /></div>));
    const handles = host.querySelectorAll<HTMLElement>('[role="slider"]');
    expect(handles.length).toBe(2);
    for (const [index, key] of ["ArrowRight", "ArrowLeft"].entries()) {
      const handle = handles[index]!;
      expect(handle.tabIndex).toBe(0);
      handle.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      expect(update.mock.calls[index]!.at(-1)[0]).toMatchObject({
        text: cue.text, startSec: index ? 0 : 0.1, endSec: index ? 3.9 : 4,
      });
    }
    expect(outer).not.toHaveBeenCalled();
  } finally {
    await React.act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
