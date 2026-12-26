import { describe, expect, it } from "vitest";
import { checkAntigravityCreditsSettings, executeAgy, parseAntigravityDirectorResult, personalAccountEnvironment } from "./antigravity-director-runner";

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
    expect(() => checkAntigravityCreditsSettings("{}")).toThrow("Use AI Credits");
    expect(() => checkAntigravityCreditsSettings('{"useG1Credits":false}')).not.toThrow();
    expect(() => checkAntigravityCreditsSettings('{"useG1Credits":true}')).toThrow("Use AI Credits");
    expect(() => checkAntigravityCreditsSettings("not JSON")).toThrow();
    expect(() => checkAntigravityCreditsSettings("null")).toThrow();
  });

  it("rejects alternate billing and unsafe file access settings", () => {
    expect(() => checkAntigravityCreditsSettings('{"useG1Credits":false,"modelProvider":"gemini"}')).toThrow("提供方");
    expect(() => checkAntigravityCreditsSettings('{"useG1Credits":false,"allowNonWorkspaceAccess":true}')).toThrow("Non-Workspace");
    expect(() => personalAccountEnvironment({ AGY_ADC_AUTH: "true" })).toThrow("ADC");
    expect(() => personalAccountEnvironment({ GEMINI_API_KEY: "secret" })).toThrow("API Key");
    expect(() => personalAccountEnvironment({ google_api_key: "secret" })).toThrow("API Key");
    expect(personalAccountEnvironment({ AGY_ADC_AUTH: "false", PATH: "test" })).toEqual({ PATH: "test" });
  });

  it("captures successful child output and rejects a cancelled child", async () => {
    const signal = new AbortController();
    const output = await executeAgy(process.execPath, ["-e", "console.log('ok')"],
      process.cwd(), process.env, signal.signal, 5000);
    expect(output.trim()).toBe("ok");
    const pending = executeAgy(process.execPath, ["-e", "setInterval(()=>{},1000)"],
      process.cwd(), process.env, signal.signal, 5000);
    signal.abort();
    await expect(pending).rejects.toThrow("取消");
  });
});
