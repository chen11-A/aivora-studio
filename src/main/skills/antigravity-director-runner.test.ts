import { describe, expect, it } from "vitest";
import { checkAntigravityCreditsSettings, parseAntigravityDirectorResult } from "./antigravity-director-runner";

describe("Antigravity director protocol", () => {
  it("accepts only successful structured results for the current task", () => {
    const payload = { handoffId: "ticket", assets: [], scenes: [] };
    expect(JSON.parse(parseAntigravityDirectorResult(JSON.stringify({
      status: "SUCCESS", structured_output: payload,
    }), "ticket"))).toEqual(payload);
    expect(() => parseAntigravityDirectorResult(JSON.stringify({
      status: "SUCCESS", structured_output: payload,
    }), "other")).toThrow("编号");
    expect(() => parseAntigravityDirectorResult(JSON.stringify({
      status: "ERROR", structured_output: payload,
    }), "ticket")).toThrow();
    expect(() => parseAntigravityDirectorResult('{"status":"SUCCESS","response":"{}"}', "ticket")).toThrow();
    expect(() => parseAntigravityDirectorResult("not JSON", "ticket")).toThrow();
  });

  it("blocks configured overage credits and malformed settings", () => {
    expect(() => checkAntigravityCreditsSettings("{}")).not.toThrow();
    expect(() => checkAntigravityCreditsSettings('{"useG1Credits":false}')).not.toThrow();
    expect(() => checkAntigravityCreditsSettings('{"useG1Credits":true}')).toThrow("Use AI Credits");
    expect(() => checkAntigravityCreditsSettings("not JSON")).toThrow();
    expect(() => checkAntigravityCreditsSettings("null")).toThrow();
  });
});
