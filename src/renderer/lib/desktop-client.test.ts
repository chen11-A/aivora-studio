import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveStudioRuntime } from "./studio-runtime";
import { getDesktopClient } from "./desktop-client";

afterEach(() => vi.unstubAllGlobals());

describe("desktop bridge fail closed", () => {
  it("refuses an in-memory client when the packaged desktop bridge is missing", () => {
    vi.stubGlobal("window", { location: { protocol: "file:", search: "?demo=1" } });
    expect(() => getDesktopClient()).toThrow("桌面连接不可用");
  });
});


it("allows only an explicit web demo and blocks a partial or absent Electron preload", () => {
  const location = { protocol: "http:", search: "?demo=1" };
  expect(resolveStudioRuntime({ location })).toBe("demo");
  expect(resolveStudioRuntime({ location: { ...location, search: "" } })).toBe("blocked");
  expect(resolveStudioRuntime({ location, aivora: {} })).toBe("blocked");
  expect(resolveStudioRuntime({ location, navigator: { userAgent: "Electron/40" } })).toBe("blocked");
  expect(resolveStudioRuntime({ location: { ...location, protocol: "file:" } })).toBe("blocked");
});
