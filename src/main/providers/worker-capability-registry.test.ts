import { describe, expect, it, vi } from "vitest";
import {
  checkWorkerCapabilityMode,
  clearWorkerCapabilitiesV2,
  evaluateWorkerHealthCompliance,
  evaluateWorkerModelCompliance,
  getWorkerCapabilitiesV2,
  parseWorkerHealthV2,
  rememberWorkerCapabilitiesV2,
} from "./worker-capability-registry";

describe("Worker Capability Registry v2 & Open-Source Compliance Stack", () => {
  it("parses /aivora/health v2 payloads cleanly including null vramMb and legacy v1 fallback", () => {
    const parsed = parseWorkerHealthV2({
      ok: true,
      referenceImages: true,
      referenceVideo: true,
      ttsModels: ["cosyvoice-2.0", "gpt-sovits"],
      lipsyncModels: ["musetalk-1.5"],
      vramMb: 24576,
      vramTier: "24gb",
      supportsOpticalBridge: true,
      modelDescriptors: [
        {
          id: "wan2.1-vace",
          label: "Wan2.1-VACE",
          capability: "video",
          supportedModes: ["first_frame", "first_last", "multimodal_ref"],
          supportsReferenceImages: true,
          maxReferenceImages: 4,
          supportsReferenceVideo: true,
          supportsFirstLastFrame: true,
        },
      ],
    });

    expect(parsed).not.toBeNull();
    expect(parsed!.referenceImages).toBe(true);
    expect(parsed!.referenceVideo).toBe(true);
    expect(parsed!.ttsModels).toEqual(["cosyvoice-2.0", "gpt-sovits"]);
    expect(parsed!.lipsyncModels).toEqual(["musetalk-1.5"]);
    expect(parsed!.vramMb).toBe(24576);
    expect(parsed!.vramTier).toBe("24gb");
    expect(parsed!.supportsOpticalBridge).toBe(true);
    expect(parsed!.modelDescriptors?.[0]?.commercialSafe).toBe(true);
    expect(parsed!.modelDescriptors?.[0]?.licenseNote).toBe("Apache-2.0");

    // Null vramMb (no GPU) must not fail schema parsing
    const noGpu = parseWorkerHealthV2({
      ok: true,
      referenceImages: false,
      referenceVideo: false,
      vramMb: null,
      vramTier: "8gb",
      ttsModels: ["cosyvoice-2.0"],
    });
    expect(noGpu).not.toBeNull();
    expect(noGpu!.vramMb).toBeUndefined();
    expect(noGpu!.vramTier).toBe("8gb");

    // Legacy v1 aivora_capabilities fallback
    const legacy = parseWorkerHealthV2({
      aivora_capabilities: {
        version: "aivora-worker-capabilities-v1",
        models: [{ id: "wan2.2-i2v-5b", video_inputs: ["reference_images", "reference_video_base64"] }],
      },
    });
    expect(legacy).not.toBeNull();
    expect(legacy!.referenceImages).toBe(true);
    expect(legacy!.referenceVideo).toBe(true);
  });

  it("marks commercial-safe open-source stack as ok and warns on CC-BY-NC / HunyuanVideo restrictions", () => {
    for (const safeModel of ["wan2.1-vace", "cosyvoice-2.0", "gpt-sovits", "musetalk-1.5", "rife-v4.25"]) {
      const report = evaluateWorkerModelCompliance(safeModel, 24576);
      expect(report.known).toBe(true);
      expect(report.commercialSafe).toBe(true);
      expect(report.severity).toBe("ok");
      expect(report.vramWarning).toBeNull();
    }

    const f5 = evaluateWorkerModelCompliance("f5-tts", 12288);
    expect(f5.commercialSafe).toBe(false);
    expect(f5.severity).toBe("warning");
    expect(f5.license).toContain("CC-BY-NC");
    expect(f5.summary).toContain("黄色合规警告");

    const fish = evaluateWorkerModelCompliance("fish-speech", 12288);
    expect(fish.commercialSafe).toBe(false);
    expect(fish.severity).toBe("warning");
    expect(fish.license).toContain("CC-BY-NC");

    const hunyuan = evaluateWorkerModelCompliance("hunyuan-video", 16384);
    expect(hunyuan.commercialSafe).toBe(false);
    expect(hunyuan.severity).toBe("warning");
    expect(hunyuan.summary).toContain("EU/UK/KR");
    expect(hunyuan.vramWarning).toContain("24576MB");

    const caps = parseWorkerHealthV2({
      vramMb: 12288,
      ttsModels: ["cosyvoice-2.0", "f5-tts"],
      lipsyncModels: ["musetalk-1.5"],
      modelDescriptors: [
        { id: "wan2.1-vace", label: "Wan2.1-VACE", capability: "video", supportedModes: ["first_frame", "multimodal_ref"] },
      ],
    })!;
    const summary = evaluateWorkerHealthCompliance(caps, ["hunyuan-video"]);
    expect(summary.commercialSafeAll).toBe(false);
    expect(summary.warnings.map((w) => w.modelId)).toEqual(["f5-tts", "hunyuan-video"]);
  });

  it("checks capability modes and enforces endpoint/credential cache isolation with TTL", () => {
    vi.useFakeTimers();
    try {
      const caps = rememberWorkerCapabilitiesV2("https://worker.test/", "token-1", {
        version: "aivora-worker-capabilities-v2",
        referenceImages: true,
        referenceVideo: true,
        ttsModels: ["cosyvoice-2.0", "gpt-sovits"],
        lipsyncModels: ["musetalk-1.5"],
        supportsOpticalBridge: true,
        modelDescriptors: [
          {
            id: "wan2.1-vace",
            label: "Wan2.1-VACE",
            capability: "video",
            supportedModes: ["first_frame", "first_last", "multimodal_ref"],
            supportsReferenceImages: true,
            supportsReferenceVideo: true,
            supportsFirstLastFrame: true,
          },
          {
            id: "cosyvoice-2.0",
            label: "CosyVoice 2.0",
            capability: "speech",
            supportedModes: ["tts", "zero_shot_clone"],
            supportsAudioGeneration: true,
          },
        ],
      });
      expect(caps).not.toBeNull();
      expect(getWorkerCapabilitiesV2("https://worker.test", "token-1")).not.toBeNull();
      expect(getWorkerCapabilitiesV2("https://worker.test", "token-2")).toBeNull();
      expect(getWorkerCapabilitiesV2("https://other.test", "token-1")).toBeNull();

      expect(checkWorkerCapabilityMode(caps, "wan2.1-vace", "video", "first_last").supported).toBe(true);
      expect(checkWorkerCapabilityMode(caps, "wan2.1-vace", "tts").supported).toBe(false);
      expect(checkWorkerCapabilityMode(caps, "cosyvoice-2.0", "tts", "zero_shot_clone").supported).toBe(true);
      expect(checkWorkerCapabilityMode(caps, "gpt-sovits", "tts").supported).toBe(true);
      expect(checkWorkerCapabilityMode(caps, "musetalk-1.5", "lipsync").supported).toBe(true);
      expect(checkWorkerCapabilityMode(caps, "rife-v4.25", "video", "optical_bridge").supported).toBe(false);
      expect(checkWorkerCapabilityMode(caps, "unknown", "video", "multimodal_ref").supported).toBe(false);

      vi.advanceTimersByTime(300_001);
      expect(getWorkerCapabilitiesV2("https://worker.test", "token-1")).toBeNull();

      expect(rememberWorkerCapabilitiesV2("https://worker.test", "token-1", { ttsModels: ["cosyvoice-2.0"] })).toBeNull();
      rememberWorkerCapabilitiesV2("https://worker.test", "token-1", {
        version: "aivora-worker-capabilities-v2", ttsModels: ["cosyvoice-2.0"],
      });
      expect(getWorkerCapabilitiesV2("https://worker.test", "token-1")).not.toBeNull();
      clearWorkerCapabilitiesV2("https://worker.test", "token-1");
      expect(getWorkerCapabilitiesV2("https://worker.test", "token-1")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
