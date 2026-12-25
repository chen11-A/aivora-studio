import type { SeamContinuationDesktopApi } from "../../shared/types/seam-continuation";

export function createSeamContinuationFallback(): SeamContinuationDesktopApi {
  return {
    analyzeSeamContinuation: async () => {
      throw new Error("请在桌面端分析接缝素材并检查余量");
    },
    exportSeamFlowPack: async () => ({ ok: false, message: "请在桌面端导出 Flow 单接缝素材包" }),
    submitSeamApiContinuation: async () => ({ ok: false, message: "请在桌面端通过已配置视频模型提交生成" }),
    importSeamCandidate: async () => ({ ok: false, message: "请在桌面端导入或扫描接缝回片" }),
    previewSeamCandidate: async () => ({ ok: false, message: "请在桌面端渲染双边接缝对比试片" }),
    adoptSeamCandidate: async () => ({ ok: false, message: "请在桌面端局部采用接缝候选" }),
    rejectSeamCandidate: async () => ({ ok: false, message: "请在桌面端拒绝接缝候选" }),
    undoSeamAdoption: async () => ({ ok: false, message: "请在桌面端撤销接缝采用" }),
  };
}
