import type { DirectorSplitResult } from "../../shared/director-web-handoff";
import type { ModelCenterSnapshot } from "../../shared/types/provider";

export type DirectorSplitGateDecision =
  | { action: "run_offline" }
  | { action: "run_ai" }
  | {
      action: "block";
      errorCode: NonNullable<DirectorSplitResult["errorCode"]>;
      message: string;
    };

/**
 * Ensures AI director split NEVER silently falls back to offline rule split when credential storage
 * is unavailable, an OAuth account is disconnected/expired, or an explicit AI split has no script model.
 */
export function resolveDirectorSplitGate(
  snap: ModelCenterSnapshot,
  mode?: "ai" | "offline",
): DirectorSplitGateDecision {
  if (mode === "offline") {
    return { action: "run_offline" };
  }

  const binding = snap.routing.script;
  if (!snap.vaultAvailable && (!binding || binding.source === "oauth")) {
    return {
      action: "block",
      errorCode: "AUTH_VAULT_UNAVAILABLE",
      message:
        "未登录／本机无法安全保存凭证：当前环境无法安全保存或读取账号授权，已拦截 AI 拆镜（不会静默切换为离线拆镜）。请在支持系统密钥链的桌面环境登录，或改用「Gemini 网页拆镜」／手动选择「本地规则拆镜」。",
    };
  }

  if (!binding) {
    if (mode === "ai") {
      return {
        action: "block",
        errorCode: "NO_SCRIPT_MODEL",
        message:
          "未登录或未配置 AI 剧本模型，已拦截 AI 拆镜（不会静默切换为离线拆镜）。请先在「模型中心」登录 ChatGPT 或配置 API Key，或手动点击「本地规则拆镜（离线预览）」。",
      };
    }
    return { action: "run_offline" };
  }

  if (binding.source === "oauth") {
    const acc = snap.oauthAccounts.find((a) => a.providerId === binding.sourceId);
    if (!acc || acc.status !== "connected") {
      const reason = acc?.status === "expired" ? "登录已过期" : "请先在模型中心完成授权";
      return {
        action: "block",
        errorCode: "OAUTH_NOT_LOGGED_IN",
        message: `${acc?.displayName ?? "网页账号"}未登录（${reason}），已拦截 AI 拆镜（不会静默切换为离线拆镜）。`,
      };
    }
  }

  return { action: "run_ai" };
}
