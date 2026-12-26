import { ConnectionBoundaries } from "./ConnectionBoundaries";
import { AssistantDirectory } from "./AssistantDirectory";
import { useState, type ReactNode } from "react";
import { ChevronDown, Clapperboard, Settings2, Sparkles, type LucideIcon } from "lucide-react";
import {
  GEMINI_OMNI_VIDEO_MODEL, GEMINI_OFFICIAL_BASE_URL,
  isVideoOnlyProvider,
  type ModelCenterSnapshot,
} from "@shared/types/provider";
import { getDesktopClient } from "../../lib/desktop-client";
import { supportsOAuthModel } from "../../lib/provider-auto-route";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import { TASKS, canAssign, describeRoute } from "./model-assignments";
import { ProjectBudgetSection } from "./ProjectBudgetSection";

export type SettingsPanel = "providers" | "routes" | "accounts";

export async function refreshOAuthDirectory(providerId: "chatgpt-web" | "grok-web" = "chatgpt-web") {
  const client = getDesktopClient();
  try {
    const result = providerId === "chatgpt-web" ? await client.refreshChatGptModels() : await client.refreshOAuthModels(providerId);
    useStudioStore.setState({ modelCenter: await client.getModelCenter() });
    if (!result.ok) useStudioStore.getState().showToast(result.message, 3600);
    return result.ok;
  } catch {
    useStudioStore.getState().showToast("刷新目录失败，请检查网络和登录状态。", 3600);
    return false;
  }
}

function TaskRow({ icon: Icon, title, detail, status, warning, action, children }: {
  icon: LucideIcon;
  title: string;
  detail: ReactNode;
  status: string;
  warning?: boolean;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="py-3.5 first:pt-1">
      <div className="flex items-center gap-3 flex-wrap">
        <span className="rounded-xl p-2.5 bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)]">
          <Icon className="w-[18px] h-[18px]" />
        </span>
        <div className="min-w-[150px] flex-1">
          <div className="flex items-baseline gap-x-2 flex-wrap">
            <h3 className="text-[14px] font-semibold text-[var(--text-primary)]">{title}</h3>
            <span className={warning ? "text-[12px] text-[var(--accent-amber-text)]" : "text-[12px] text-[var(--text-secondary)] [overflow-wrap:anywhere]"}>{status}</span>
          </div>
          <div className="mt-1 text-[12px] leading-relaxed text-[var(--text-secondary)] [overflow-wrap:anywhere]">{detail}</div>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function ConnectVideo({ onClose }: { onClose: () => void }) {
  const save = useStudioStore((s) => s.saveProvider);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  return (
    <form className="mt-3 rounded-lg p-3 bg-[var(--bg-inset)] text-xs text-[var(--text-secondary)]" onSubmit={async (event) => {
      event.preventDefault();
      const input = event.currentTarget.elements.namedItem("key") as HTMLInputElement;
      const apiKey = input.value.trim();
      if (!apiKey || busy || !useStudioStore.getState().modelCenter?.vaultAvailable) return;
      setBusy(true);
      setError(false);
      input.value = "";
      try {
        await save({
          protocol: "gemini-official", name: "Google Gemini · Omni 视频", enabled: true,
          baseUrl: GEMINI_OFFICIAL_BASE_URL, models: [GEMINI_OMNI_VIDEO_MODEL],
          purpose: "video-only", apiKey,
        });
        onClose();
      } catch {
        setError(true);
      } finally {
        setBusy(false);
      }
    }}>
      <label htmlFor="omni-key">Google AI Studio 密钥 · 仅用于视频生成</label>
      <div className="flex gap-2 items-center flex-wrap my-2">
        <input id="omni-key" name="key" type="password" data-testid="provider-key-input" required pattern=".*\S.*"
          disabled={busy} spellCheck={false} autoComplete="off" className="input-field min-w-0 flex-1 text-xs"
          placeholder="粘贴已有密钥" />
        <button className="btn-secondary" type="button" disabled={busy} onClick={onClose}>取消</button>
        <button className="btn-primary" type="submit" disabled={busy} data-testid="provider-save-btn">
          {busy ? "保存中…" : "保存连接"}
        </button>
      </div>
      <p>Google 官方接口 · {GEMINI_OMNI_VIDEO_MODEL}。保存到本机加密库后，可在此刷新目录并确认用途。</p>
      {error && <p role="alert" className="mt-1 text-[var(--accent-danger-text)]">保存失败，请检查安全凭据库和已有连接。</p>}
    </form>
  );
}

export function ModelOverview({ snapshot, onSettings }: {
  snapshot: ModelCenterSnapshot;
  onSettings: (panel: SettingsPanel) => void;
}) {
  const [expanded, setExpanded] = useState<"video" | "script" | "optional" | null>(null);
  const [busy, setBusy] = useState(false);
  const [catalogStatus, setCatalogStatus] = useState<"idle" | "loading" | "ready" | "failed">("idle");
  const login = useAiGenerationStore((s) => s.startOAuthLogin);
  const refreshProvider = useAiGenerationStore(s => s.fetchProviderModels);
  const fetchingProvider = useAiGenerationStore(s => s.fetchingProviderId);
  const loggingIn = useAiGenerationStore((s) => s.oauthBusyId === "chatgpt-web");
  const loginError = useAiGenerationStore((s) => s.oauthErrorByProvider["chatgpt-web"]);
  const update = useStudioStore((s) => s.updateRouting);
  const { vaultAvailable, routing } = snapshot;
  const gpt = snapshot.oauthAccounts.find((acc) => acc.providerId === "chatgpt-web");
  const connected = vaultAvailable && gpt?.status === "connected";
  const choices = connected && gpt.catalog ? gpt.models.filter((id) => supportsOAuthModel("script", gpt.providerId, id)) : [];
  const assistant = describeRoute(snapshot, "script");
  const video = describeRoute(snapshot, "video");
  const gptSelected = routing.script?.source === "oauth" && routing.script.sourceId === "chatgpt-web";
  const selectedName = assistant && gptSelected ? gpt?.catalog?.names[assistant.modelId] : null;
  const google = snapshot.providers.filter((p) => p.protocol === "gemini-official");
  const omni = google.length === 1 ? google[0] : undefined;
  const usingPreset = omni && isVideoOnlyProvider(omni) && omni.enabled && omni.hasSecret &&
    omni.lastTestOk !== false && canAssign(omni, "video", GEMINI_OMNI_VIDEO_MODEL);
  const refreshOmni = !!omni && omni.enabled && omni.hasSecret && isVideoOnlyProvider(omni) &&
    !omni.catalogModels?.includes(GEMINI_OMNI_VIDEO_MODEL) && (!video ||
      (routing.video?.source === "provider" && routing.video.sourceId === omni.id));
  const videoName = video?.name === "Google Gemini · Omni 视频" && usingPreset ? "Google" : video?.name;
  const toggle = (key: typeof expanded) => setExpanded((value) => value === key ? null : key);
  const optional = TASKS.filter(({ key }) => !["script", "video"].includes(key)).map((task) =>
    ({ ...task, route: describeRoute(snapshot, task.key) }));
  const missing = optional.filter(({ route }) => route?.problem);
  const assigned = optional.filter(({ route }) => route);
  async function refreshChoices() {
    if (busy || !connected || catalogStatus === "loading") return;
    setCatalogStatus("loading");
    setCatalogStatus(await refreshOAuthDirectory() ? "ready" : "failed");
  }

  // Refresh only opens the picker.
  async function enableAssistant() {
    if (routing.script || !connected || busy || catalogStatus === "loading") return;
    await refreshChoices();
    if (!useStudioStore.getState().modelCenter?.routing.script) setExpanded("script");
  }

  async function apply(task: "script" | "video", modelId: string) {
    if (busy || !vaultAvailable) return;
    const binding = task === "script"
      ? { source: "oauth" as const, sourceId: "chatgpt-web", modelId }
      : omni && { source: "provider" as const, sourceId: omni.id, modelId };
    if (!binding) return;
    setBusy(true);
    try {
      await update({ [task]: binding }, snapshot.routingRevision);
      setExpanded(null);
    } catch {
      useStudioStore.getState().showToast("模型选择未保存，请检查连接。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3" data-testid="model-overview">
      <div className="text-xs leading-relaxed text-[var(--text-secondary)]">
        <strong className="text-[var(--text-primary)]">不用连接账号也能先看节奏。</strong>
        在剧本中用本地规则拆镜，分镜里给空镜补临时图卡，或导入已有图片、视频和原声。
        本地试播与导出预览不调用在线生成。临时图卡只能预演，正式交付前需换成可用画面。
      </div>
      <ConnectionBoundaries account={connected ? gpt : undefined} providers={snapshot.providers} model={gptSelected ? routing.script?.modelId : undefined} />
      <div className="divide-y divide-[var(--border-subtle)]">
        <TaskRow icon={Sparkles} title="创作助手"
          status={assistant ? [assistant.name, selectedName || assistant.modelId, assistant.problem].filter(Boolean).join(" · ") :
            connected ? "ChatGPT 已登录 · 尚未启用" : "本地规则拆镜"}
          warning={Boolean(assistant?.problem)}
          detail={assistant?.problem ? "已保留原选择，请检查连接或更换模型。" :
            assistant ? gptSelected ? "用 ChatGPT 拆解剧本、规划分镜、讨论镜头。看图需模型支持并由你确认。" :
              "由所选服务处理剧本拆镜与分镜规划。" :
            connected ? "读取账号目录后由你选择文字模型。查看目录不会发送作品内容。" :
            "可直接在本机拆镜。登录 ChatGPT 后可用账号里的文字模型规划分镜，无需 API 密钥。"}
          action={!assistant && connected ?
            <button type="button" className="btn-primary" data-testid="model-assistant-enable"
              disabled={busy || catalogStatus === "loading"} onClick={() => void enableAssistant()}>
              {catalogStatus === "loading" ? "正在读取目录…" : "选择助手模型"}
            </button> : !assistant || gptSelected ? connected ?
            <button type="button" className="btn-secondary" data-testid="model-assistant-choose"
              title="从 OpenAI 更新账号目录，不发送作品内容" aria-expanded={expanded === "script"} onClick={() => {
                toggle("script");
                if (expanded !== "script") void refreshChoices();
              }}>选择模型</button> :
            <button type="button" className="btn-primary" data-testid="model-assistant-login"
              disabled={!vaultAvailable || loggingIn} onClick={() => void login("chatgpt-web")}>
              {loggingIn ? "等待授权…" : "登录 ChatGPT"}
            </button> :
            <button type="button" className="btn-secondary" onClick={() => onSettings("routes")}>更换模型</button>}>
          {!vaultAvailable && <p className="text-xs mt-2 text-[var(--accent-danger-text)]" role="alert"
            data-testid="oauth-error-chatgpt-web"><span data-testid="oauth-status-chatgpt-web">未登录／本机无法安全保存凭证</span>，请先恢复系统安全凭据库。</p>}
          {loginError && !connected && vaultAvailable && <p role="alert" className="text-xs mt-2 text-[var(--accent-danger-text)]">{loginError}</p>}
          {expanded === "script" && connected && <div className="mt-2 rounded-lg p-3 bg-[var(--bg-inset)] text-[12px]" data-testid="model-assistant-catalog">
            <div className="flex items-center gap-3 justify-between text-[var(--text-secondary)]">
              <div aria-live="polite">
                {catalogStatus === "loading" ? "正在读取 ChatGPT 账号目录…" :
                  catalogStatus === "failed" ? <span className="text-[var(--accent-amber-text)]">刷新失败，{choices.length ? "仅显示本机缓存" : "没有本机缓存"}</span> :
                  gpt.catalog ? <span>账号目录 {gpt.catalog.listedCount} 个 · 可选文字模型 {choices.length} 个</span> :
                  <span>本机缓存 · 尚未核实账号目录</span>}
                {!assistant && catalogStatus === "ready" && !choices.length &&
                  <p role="status">账号未返回可用的文字模型，仍可在本机拆镜。</p>}
                {gpt.catalog && <p className="mt-1 text-[11px] text-[var(--text-muted)]">上次更新 {new Date(gpt.catalog.fetchedAt).toLocaleString("zh-CN", { hour12: false })}</p>}
              </div>
              <button type="button" disabled={busy || catalogStatus === "loading"} className="btn-secondary shrink-0"
                data-testid="refresh-chatgpt-models" onClick={() => void refreshChoices()}>刷新目录</button>
            </div>
            {gpt.catalog && <AssistantDirectory key={gpt.catalog.fetchedAt} catalog={gpt.catalog} choices={choices}
              disabled={busy || catalogStatus === "loading" || catalogStatus === "failed"}
              current={gptSelected ? routing.script?.modelId : undefined}
              choose={id => void apply("script", id)} />}
            {gptSelected && routing.script && choices.includes(routing.script.modelId) && (
              <p className="text-[var(--text-muted)] mt-2">
                {gpt.catalog?.imageInputs?.[routing.script.modelId] === "declared" ? "账号目录标明当前模型支持图片输入，尚未实测。" :
                 gpt.catalog?.imageInputs?.[routing.script.modelId] === "unsupported" ? "当前模型的输入类型不含图片。" :
                 "账号目录未确认当前模型能否看图。"}
              </p>
            )}
            <p className="text-[var(--text-muted)] mt-2">这里选择文字助手。镜头讨论默认仅发文字，支持看图的模型可经确认附带一张首帧。当前登录通道不提供生图、视频生成或配音。</p>
          </div>}
        </TaskRow>

        <TaskRow icon={Clapperboard} title="视频生成"
          status={video?.problem ?? (video ? videoName + " · " + video.modelId : google.length ? "已有 Google 连接" : "可选")}
          warning={Boolean(video?.problem)}
          detail={refreshOmni ? "请读取已保存连接的目录。只查询模型，不发送作品、不生成视频。" :
            video ? "在线样片和草稿也可能计费，请在发送前核对规格与估价。赠金和余额请在服务商核对。" :
            google.length ? "尚未选作视频生成，仍可导入已有视频。" : "可导入视频，或连接 Google 生成新镜头。"}
          action={refreshOmni && omni ?
            <button type="button" className="btn-secondary" disabled={!!fetchingProvider || !vaultAvailable}
              onClick={() => void refreshProvider(omni.id).catch(() => useStudioStore.getState().showToast("目录未更新，请检查原连接。"))}>
              {fetchingProvider === omni.id ? "正在读取目录…" : "刷新视频目录"}
            </button> :
            video || google.length ? !video && usingPreset ?
            <button type="button" className="btn-secondary" disabled={busy || !vaultAvailable}
              onClick={() => void apply("video", GEMINI_OMNI_VIDEO_MODEL)}>使用 Omni</button> :
            <button type="button" className="btn-secondary" onClick={() => onSettings(video?.problem ? "providers" : "routes")}>
              {video?.problem ? "检查连接" : "选择模型"}
            </button> :
            <button type="button" className="btn-secondary" disabled={!vaultAvailable} data-testid="model-video-connect"
              aria-expanded={expanded === "video"} onClick={() => toggle("video")}>连接 Google</button>}>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">手动交接到 Flow 使用网页积分。调用 Google API 按云项目计费，不能保证仅扣赠金。</p>
          {expanded === "video" && !video && !google.length && vaultAvailable && <ConnectVideo onClose={() => setExpanded(null)} />}
        </TaskRow>

      </div>

      <section className="rounded-xl border border-[var(--border-subtle)] text-[12px]">
        <button type="button" data-testid="model-optional-toggle" aria-expanded={expanded === "optional"}
          className="w-full flex items-center gap-2 text-left px-3.5 py-3 cursor-pointer"
          onClick={() => toggle("optional")}>
          <span className="font-medium text-[var(--text-primary)] shrink-0">图片、声音与 3D</span>
          <span className={missing.length ? "text-[var(--accent-amber-text)]" : "text-[var(--text-secondary)]"}>
            {missing.length ? missing.map((item) => item.label).join("、") + "需检查" :
              assigned.length ? "已配置" + assigned.map((item) => item.label).join("、") : "导入图片、保留原声，其他功能按需开启"}
          </span>
          <ChevronDown className={"w-4 h-4 ml-auto shrink-0 " + (expanded === "optional" ? "rotate-180" : "")} />
        </button>
        {expanded === "optional" && <div className="px-3.5 pb-3 text-[var(--text-secondary)] space-y-2">
          <p>ChatGPT 登录仅用于创作助手。可导入已有素材，按需连接其他生成服务。</p>
          {optional.map(({ key, label, fallback, route }) =>
            <div className="flex gap-3" key={key}>
              <span className="shrink-0">{label}</span>
              <span className="[overflow-wrap:anywhere]">{route ? route.problem ?? (route.name + " · " + route.modelId) : fallback}</span>
            </div>)}
          <button type="button" className="btn-secondary" onClick={() => onSettings("routes")}>按任务选择模型</button>
        </div>}
      </section>
      <ProjectBudgetSection />
      <div className="flex gap-3 items-center justify-between flex-wrap">
        <span className="text-[11px] text-[var(--text-muted)]">模型名称表示当前选择，实际权限以调用结果为准。</span>
        <button type="button" className="btn-secondary" data-testid="model-advanced-toggle" onClick={() => onSettings("providers")}>
          <Settings2 className="w-3.5 h-3.5" />高级设置
        </button>
      </div>
    </div>
  );
}
