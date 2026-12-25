import { afterEach, describe, expect, it, vi } from "vitest";
import { getDesktopClient } from "./desktop-client";

afterEach(() => vi.unstubAllGlobals());

describe("desktop bridge fail closed", () => {
  it("refuses an in-memory client when the packaged desktop bridge is missing", () => {
    vi.stubGlobal("window", { location: { protocol: "file:", search: "?demo=1" } });
    expect(() => getDesktopClient()).toThrow("桌面连接不可用");
  });
});
