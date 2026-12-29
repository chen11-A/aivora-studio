import type { V33ExportDesktopApi } from "../../shared/types/v33-export-ipc";

/** Browser / happy-dom preview stubs for v3.3 Export area methods (desktop-only actions reject or return safe empty results). */
export function createV33ExportPreviewApi(): V33ExportDesktopApi {
  return {
    readShotReviewFrames: async () => ({ ok: false, message: "逐帧复核仅在桌面端可用。" }),
    prepareAuxiliaryAction: async () => ({
      ok: false,
      message: "浏览器预览模式不支持发起远端辅助任务，请在桌面端确认并执行。",
    }),
    translateEpisodeSubtitlesV33: async () => ({
      ok: false,
      message: "浏览器预览模式不支持出海译制，请在桌面端使用。",
    }),
    inspectShotVisualsV33: async () => ({
      ok: false,
      message: "浏览器预览模式不支持视觉审片，请在桌面端使用。",
    }),
    getShotVisualReview: async () => ({
      ok: true,
      record: null,
      currentDigest: "",
      isStale: false,
      staleReason: null,
    }),
    confirmTimedVisualReview: async () => ({
      ok: false,
      message: "浏览器预览模式不支持登记时码复核，请在桌面端使用。",
    }),
  };
}
