import { OPENAI_API_BASE, isOpenAiProject } from "@shared/openai-catalog";
import { XAI_API_BASE } from "@shared/xai-api";
import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ClipboardPaste, ExternalLink, Plus, Save, X } from "lucide-react";
import { COLAB_NOTEBOOK_URL, parseComfyConnectCode } from "@shared/comfy-connect";
import {
  GEMINI_OFFICIAL_BASE_URL,
  GEMINI_OMNI_VIDEO_MODEL,
  HttpBaseUrlSchema,
  isVideoOnlyProvider,
  type CustomProviderProtocol,
  type ProviderConfigView,
  type SaveProviderConfigInput,
} from "@shared/types/provider";
import { CollapsibleRegion } from "../../components/ui/CollapsibleRegion";
import { getDesktopClient } from "../../lib/desktop-client";
import { getProtocolDefaultName } from "../../lib/human-labels";
import { V3_DIALOGUE_PROVIDER_PROTOCOLS, type ProviderProtocolPreset } from "./provider-v3-presets";
export const PROVIDER_PROTOCOLS: ProviderProtocolPreset[] = [
  {
    id: "gemini-official",
    label: "Google Gemini 官方服务",
    defaultUrl: GEMINI_OFFICIAL_BASE_URL,
    defaultModels:
      "gemini-4-hydrogen, gemini-nano-banana-2.1, gemini-omni-1.2-flash, gemini-3.8-flash-tts, lyria-3.5",
    keyPlaceholder: "粘贴 Google AI Studio 密钥",
    hint: "刷新目录后可勾选空白任务。实际可用能力取决于项目权限和结算状态。",
    presetEndpoint: true,
  },
  {
    id: "xai-official", label: "xAI API · 独立计费", defaultUrl: XAI_API_BASE, defaultModels: "",
    keyPlaceholder: "粘贴 xAI API Key", presetEndpoint: true,
    hint: "保存后刷新官方目录，勾选用途。与旧 Grok 登录独立计费。",
  },
  {
    id: "seedance-video",
    label: "即梦 Seedance 2.0 / 2.5（火山方舟官方）",
    defaultUrl: "https://ark.cn-beijing.volces.com",
    defaultModels: "doubao-seedance-2-0-260128, doubao-seedance-2-0-fast-260128",
    keyPlaceholder: "粘贴火山方舟 API Key",
    hint: "手填名称需经目录确认；如需使用自定义接入点（ep-...）可展开下方高级设置修改。",
    presetEndpoint: true,
  },
  {
    id: "kling-video",
    label: "可灵 Kling 官方视频接口",
    defaultUrl: "https://api-beijing.klingai.com",
    defaultModels: "kling-v2-master, kling-v1-6",
    keyPlaceholder: "粘贴可灵主密钥（Access Key）",
    hint: "需同时填写主密钥与副密钥，仅在本地签名校验，不会明文存储。",
    presetEndpoint: true,
  },
  {
    id: "comfy-worker",
    label: "ComfyUI 远程算力（本地显卡 / AutoDL / Colab）",
    defaultUrl: "https://your-tunnel.trycloudflare.com",
    defaultModels: "flux-schnell, wan2.2-i2v-5b",
    keyPlaceholder: "访问令牌（由 Colab / Worker 启动时生成）",
    hint: "同时支持生图与生视频；下次重开只需点「编辑」粘贴新连接码即可秒换地址。",
    presetEndpoint: false,
  },
  {
    id: "openai-chat",
    label: "OpenAI API · 剧本对话（含兼容服务）",
    defaultUrl: OPENAI_API_BASE,
    defaultModels: "",
    keyPlaceholder: "粘贴 API Key（加密保存至本机）",
    hint: "兼容 OpenAI、DeepSeek、OpenRouter、硅基流动及任意兼容中转站。",
    presetEndpoint: true,
  },
  {
    id: "openai-image",
    label: "OpenAI API · 生图与编辑（含兼容服务）",
    defaultUrl: OPENAI_API_BASE,
    defaultModels: "",
    keyPlaceholder: "粘贴 API Key（加密保存至本机）",
    hint: "支持自动带参考图生图，过大参考图会自动无损压缩。",
    presetEndpoint: true,
  },
  {
    id: "openai-tts",
    label: "OpenAI API · 配音（含兼容服务）",
    defaultUrl: OPENAI_API_BASE,
    defaultModels: "",
    keyPlaceholder: "粘贴 API Key（加密保存至本机）",
    hint: "生成配音后自动测算准确时长，方便镜头节奏贴合。",
    presetEndpoint: true,
  },
  {
    id: "fal-3d",
    label: "fal.ai 真深度 / 单图转 3D 网关（推荐 · 1 个密钥兼顾深度浮雕 + .glb）",
    defaultUrl: "https://queue.fal.run",
    defaultModels: "fal-ai/image-preprocessors/depth-anything/v2, fal-ai/trellis-2, fal-ai/trellis",
    keyPlaceholder: "粘贴 fal.ai API Key（key_id:key_secret）",
    hint: "Depth Anything v2 生成整张场景的真深度图（保留天空与远景，约几美分）；TRELLIS 生成主体 .glb（会去背景，沙盘自动补原图环幕）。",
    presetEndpoint: true,
  },
  {
    id: "tripo-3d",
    label: "Tripo3D 官方单图转 3D（v3 开放平台，直出带贴图 .glb）",
    defaultUrl: "https://openapi.tripo3d.ai/v3",
    defaultModels: "v3.1-20260211, P1-20260311",
    keyPlaceholder: "粘贴 Tripo API Key（tsk_...）",
    hint: "适合场景主体建筑/道具；输出会去背景，沙盘自动搭配原图环幕天穹防黑边。",
    presetEndpoint: true,
  },
  {
    id: "hunyuan-3d",
    label: "腾讯混元 3D（腾讯云 API 3.0 · SubmitHunyuanTo3DProJob）",
    defaultUrl: "https://ai3d.tencentcloudapi.com",
    defaultModels: "hunyuan-3d-pro",
    keyPlaceholder: "腾讯云 SecretId（AKID...）",
    hint: "国内站 ai3d.tencentcloudapi.com；国际站改为 hunyuan.intl.tencentcloudapi.com。需同时填写 SecretKey，按 TC3-HMAC-SHA256 签名调用。",
    presetEndpoint: false,
  },
  ...V3_DIALOGUE_PROVIDER_PROTOCOLS,
];
type ProviderEditorProps = {
  editingProvider: ProviderConfigView | null;
  onCancelEdit: () => void;
  onSave: (input: SaveProviderConfigInput) => Promise<void>;
};
export function ProviderEditorForm(props: ProviderEditorProps) {
  // Isolate drafts by saved configuration. Late connectivity results alone do not reset the form.
  const p = props.editingProvider;
  const key = p ? JSON.stringify([p.id, p.name, p.protocol, p.baseUrl, p.purpose, p.models, p.enabled, p.hasSecret, p.keyHint]) : "new";
  return <ProviderDraft key={key} {...props} />;
}
function ProviderDraft({ editingProvider, onCancelEdit, onSave }: ProviderEditorProps) {
  const [protocol, setProtocol] = useState<CustomProviderProtocol>(editingProvider?.protocol ?? "gemini-official");
  const [name, setName] = useState(() => editingProvider?.name ?? getProtocolDefaultName("gemini-official"));
  const [nameTouched, setNameTouched] = useState(Boolean(editingProvider));
  const [baseUrl, setBaseUrl] = useState(editingProvider?.baseUrl ?? GEMINI_OFFICIAL_BASE_URL);
  const [apiKey, setApiKey] = useState("");
  const [secondaryKey, setSecondaryKey] = useState("");
  const [modelsText, setModelsText] = useState(() => editingProvider?.models.join(", ") ?? PROVIDER_PROTOCOLS[0]!.defaultModels);
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(editingProvider));
  const [connectCodeInput, setConnectCodeInput] = useState("");
  const [connectNotice, setConnectNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [enableOnSave, setEnableOnSave] = useState(false);
  const pending = useRef<symbol | null>(null);
  useLayoutEffect(() => () => { pending.current = null; }, []);
  function invalidateSave() {
    pending.current = null;
    setSaving(false);
    setSaveError(null);
  }
  function clearSecrets() {
    setEnableOnSave(false);
    setApiKey("");
    setSecondaryKey("");
    setConnectCodeInput("");
    setConnectNotice(null);
  }
  const canKeepSecret = editingProvider?.hasSecret && protocol === editingProvider.protocol && baseUrl === editingProvider.baseUrl;
  const activeMeta = PROVIDER_PROTOCOLS.find((p) => p.id === protocol) ?? PROVIDER_PROTOCOLS[0]!;
  const official = isOpenAiProject(protocol, baseUrl);
  const isHunyuan = protocol === "hunyuan-3d";
  const needsSecondaryKey = protocol === "kling-video" || isHunyuan;
  const disabled = editingProvider?.enabled === false;
  const validAddress = HttpBaseUrlSchema.safeParse(baseUrl).success;
  const canEnable = validAddress && Boolean(canKeepSecret || protocol.endsWith("-worker") ||
    (apiKey.trim() && (!needsSecondaryKey || secondaryKey.trim())));
  const isComfy = protocol === "comfy-worker";
  const lockedPurpose = Boolean(editingProvider && isVideoOnlyProvider(editingProvider));
  const videoOnly = lockedPurpose || (!editingProvider && protocol === "gemini-official" &&
    modelsText.trim() === GEMINI_OMNI_VIDEO_MODEL && baseUrl.trim().replace(/\/+$/, "") === GEMINI_OFFICIAL_BASE_URL);
  const showEndpointFields = Boolean(editingProvider) || !activeMeta.presetEndpoint || advancedOpen;

  function handleProtocolChange(next: CustomProviderProtocol) {
    if (next === protocol) return;
    clearSecrets();
    setProtocol(next);
    const preset = PROVIDER_PROTOCOLS.find((p) => p.id === next);
    if (!preset) return;
    // Never pair the new protocol's key placeholder with the previous protocol's address.
    const original = editingProvider?.protocol === next ? editingProvider : null;
    setBaseUrl(original?.baseUrl ?? preset.defaultUrl);
    setModelsText(original?.models.join(", ") ?? preset.defaultModels);
    if (!nameTouched || !name.trim()) setName(getProtocolDefaultName(next));
    setAdvancedOpen(!preset.presetEndpoint);
  }

  function applyConnectCode(raw: string) {
    setEnableOnSave(false);
    setApiKey("");
    setConnectCodeInput(raw);
    if (!raw.trim()) {
      setConnectNotice(null);
      return;
    }
    const parsed = parseComfyConnectCode(raw);
    if (!parsed) {
      setConnectNotice({
        ok: false,
        text: "未识别到有效连接码，请完整粘贴 AIVORA-COMFY:: 开头的整段内容",
      });
      return;
    }
    setBaseUrl(parsed.baseUrl);
    setApiKey(parsed.apiKey);
    if (parsed.models.length > 0) setModelsText(parsed.models.join(", "));
    if ((!nameTouched || !name.trim()) && parsed.suggestedName) setName(parsed.suggestedName);
    setConnectCodeInput("");
    setConnectNotice({
      ok: true,
      text: "已自动填入地址、访问令牌与模型，请保存后刷新目录并选择任务。",
    });
  }

  function handleCancelEdit() {
    invalidateSave();
    clearSecrets();
    onCancelEdit();
  }

  async function handleSubmit() {
    if (pending.current || connectCodeInput.trim()) return;
    setSaveError(null);
    const resolvedName = official && !nameTouched ? "OpenAI API · " + (protocol === "openai-image" ? "生图" : protocol === "openai-tts" ? "配音" : "剧本") : name.trim() || getProtocolDefaultName(protocol);
    const trimmedUrl = baseUrl.trim();
    if (!trimmedUrl) return;
    const urlCheck = HttpBaseUrlSchema.safeParse(trimmedUrl);
    if (!urlCheck.success) {
      setSaveError(urlCheck.error.issues[0]?.message ?? "请输入有效的 http:// 或 https:// 接口地址");
      return;
    }
    const models = modelsText.split(/[,，\n]/).map((m) => m.trim()).filter(Boolean);
    if (!models.length && !official && protocol !== "xai-official") { setSaveError("请填写该服务的模型名称。"); return; }

    const request = Symbol();
    pending.current = request;
    setSaving(true);
    try {
      await onSave({
        id: editingProvider?.id,
        name: resolvedName,
        protocol,
        purpose: videoOnly ? "video-only" : "general",
        baseUrl: urlCheck.data,
        models,
        apiKey: apiKey.trim() || undefined,
        secondaryKey: needsSecondaryKey ? secondaryKey.trim() || undefined : undefined,
        enabled: !disabled || (enableOnSave && canEnable),
      });
    } catch (err) {
      if (pending.current === request) {
        invalidateSave();
        setSaveError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (pending.current !== request) return;
    if (editingProvider) {
      handleCancelEdit();
    } else {
      invalidateSave();
      clearSecrets();
      setNameTouched(false);
      setName(getProtocolDefaultName(protocol));
    }
  }

  return (
    <div
      className={`rounded-xl bg-[var(--bg-inset)] border p-3.5 flex flex-col gap-2.5 transition-colors ${
        editingProvider ? "border-[var(--accent-primary)]" : "border-[var(--border-subtle)]"
      }`}
      data-testid="provider-editor-form"
      onChangeCapture={invalidateSave}
    >
      {editingProvider && (
        <div className="flex items-center justify-between text-[11px] text-[var(--accent-primary-text)]">
          <span>
            正在编辑「{editingProvider.name}」· 地址或协议变更后需重新输入密钥
          </span>
          <button
            type="button"
            onClick={handleCancelEdit}
            className="aivora-pressable inline-flex items-center gap-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <X className="w-3 h-3" />
            <span>取消编辑</span>
          </button>
        </div>
      )}

      <CollapsibleRegion open={isComfy}>
        <div
          className="rounded-lg bg-[var(--bg-surface)] border border-[var(--accent-primary-border)] p-2.5 flex flex-col gap-2 mb-1"
          data-testid="colab-beginner-guide"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[11px] font-semibold text-[var(--accent-primary-text)]">
              3 步连接 Google Colab 云端显卡：
            </span>
            <button
              type="button"
              data-testid="open-colab-notebook-btn"
              onClick={() => void getDesktopClient().openExternalUrl(COLAB_NOTEBOOK_URL)}
              className="aivora-pressable h-6 px-2.5 rounded-md bg-[var(--accent-primary-soft)] border border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] text-[11px] inline-flex items-center gap-1 cursor-pointer"
            >
              <ExternalLink className="w-3 h-3" />
              <span>打开 Colab 启动页</span>
            </button>
          </div>
          <ol className="text-[11px] text-[var(--text-secondary)] list-decimal list-inside space-y-0.5">
            <li>在浏览器打开 Colab，将运行时切换为 L4 或 A100 GPU；</li>
            <li>依次运行 1、2、3 步，复制底部打印的一键连接码；</li>
            <li>粘贴到下方输入框，软件自动填好全部信息。</li>
          </ol>
          <div className="flex items-center gap-2">
            <ClipboardPaste className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
            <input
              data-testid="comfy-connect-code-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              className="input-field h-8 text-[11px] flex-1"
              placeholder="粘贴连接码（AIVORA-COMFY::...），松手自动填入"
              value={connectCodeInput}
              onChange={(e) => applyConnectCode(e.target.value)}
            />
          </div>
          {connectNotice && (
            <div
              className={`text-[11px] ${
                connectNotice.ok ? "text-[var(--accent-success-text)]" : "text-[var(--accent-danger-text)]"
              }`}
            >
              {connectNotice.text}
            </div>
          )}
        </div>
      </CollapsibleRegion>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
        <select
          data-testid="provider-protocol-select"
          disabled={lockedPurpose}
          className="input-field h-9 text-[12px]"
          value={protocol}
          onChange={(e) => handleProtocolChange(e.target.value as CustomProviderProtocol)}
        >
          {PROVIDER_PROTOCOLS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
        <input
          data-testid="provider-key-input"
          className="input-field text-[12px]"
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label="服务密钥（加密保存）"
          placeholder={
            canKeepSecret
              ? `留空保留原密钥（${editingProvider.keyHint ?? "已加密"}），或输入新密钥`
              : activeMeta.keyPlaceholder
          }
          value={apiKey}
          onChange={(e) => { setEnableOnSave(false); setApiKey(e.target.value); }}
        />
        {needsSecondaryKey && (
          <input
            data-testid="provider-secondary-key-input"
            className="input-field text-[12px] md:col-span-2"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={
              canKeepSecret
                ? `${isHunyuan ? "腾讯云 SecretKey" : "可灵副密钥 Secret Key"}（留空保留原值）`
                : isHunyuan
                  ? "腾讯云 SecretKey"
                  : "可灵副密钥（Secret Key）"
            }
            value={secondaryKey}
            onChange={(e) => { setEnableOnSave(false); setSecondaryKey(e.target.value); }}
          />
        )}
      </div>

      {/* Progressive disclosure: preset official endpoints auto-fill URL/models cleanly */}
      {!editingProvider && protocol === "gemini-official" && (
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)]">
          <button type="button" className="btn-secondary shrink-0" data-testid="gemini-video-preset"
            onClick={() => {
              invalidateSave();
              clearSecrets();
              setBaseUrl(activeMeta.defaultUrl);
              setModelsText(videoOnly ? activeMeta.defaultModels : GEMINI_OMNI_VIDEO_MODEL);
              setName(videoOnly ? getProtocolDefaultName(protocol) : "Google Gemini · Omni 视频");
              setNameTouched(!videoOnly);
              setAdvancedOpen(true);
            }}>
            {videoOnly ? "恢复多模型预设" : "仅连接 Omni 视频"}
          </button>
          {videoOnly && <span>Interactions API · 草稿 360p · 成片 720p。检测连通只查模型目录，无生成请求。</span>}
        </div>
      )}
      {!editingProvider && activeMeta.presetEndpoint && (
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="aivora-pressable self-start inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <span>自定义显示名称、接口地址或模型列表（系统已预填官方配置）</span>
          <ChevronDown
            className="w-3 h-3 transition-transform duration-[var(--dur-fast)] ease-[var(--ease-standard)]"
            style={{ transform: advancedOpen ? "rotate(180deg)" : "rotate(0deg)" }}
          />
        </button>
      )}

      <CollapsibleRegion open={showEndpointFields}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-0.5">
          <input
            data-testid="provider-name-input"
            className="input-field text-[12px]"
            placeholder="显示名称，如：Google Gemini / DeepSeek"
            value={name}
            onChange={(e) => {
              setNameTouched(true);
              setName(e.target.value);
            }}
          />
          <input
            data-testid="provider-url-input"
            readOnly={lockedPurpose || protocol === "xai-official"}
            className="input-field text-[12px]"
            placeholder={`接口地址，如：${activeMeta.defaultUrl}`}
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value);
              clearSecrets();
            }}
          />
          <input
            data-testid="provider-models-input"
            readOnly={lockedPurpose || protocol === "xai-official"}
            className="input-field text-[12px] md:col-span-2"
            placeholder="可用模型（逗号分隔）"
            value={modelsText}
            onChange={(e) => setModelsText(e.target.value)}
          />
        </div>
      </CollapsibleRegion>

      {disabled && (
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-secondary)]">
          {lockedPurpose && !validAddress && (
            <button type="button" className="btn-secondary" data-testid="provider-restore-omni"
              onClick={() => {
                invalidateSave();
                clearSecrets();
                setBaseUrl(GEMINI_OFFICIAL_BASE_URL);
                setModelsText(GEMINI_OMNI_VIDEO_MODEL);
              }}>恢复 Google Omni 官方地址</button>
          )}
          <label className="inline-flex items-center gap-1.5">
            <input type="checkbox" data-testid="provider-enable-on-save" disabled={!canEnable || saving}
              checked={canEnable && enableOnSave} onChange={(e) => setEnableOnSave(e.target.checked)} />
            保存时启用此连接
          </label>
          <span>{!canEnable ? "请先确认接口地址并补齐密钥。" : !enableOnSave ? "未勾选将保持停用。" : "启用后保留已有分配，不会更改空白任务。"}</span>
        </div>
      )}
      {saveError && (
        <div
          data-testid="provider-save-error"
          className="rounded-lg bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] px-2.5 py-1.5 text-[11px] text-[var(--accent-danger-ink)]"
        >
          保存失败：{saveError}
        </div>
      )}

      <div className="flex items-center justify-between gap-3 pt-0.5">
        <div className="text-[11px] text-[var(--text-muted)] min-w-0">
          {videoOnly ? "请在 AI Studio 核对项目赠金。保存此连接不会改变剧本、图片和语音的模型。" : official ? "OpenAI 官方 API · api.openai.com。使用项目密钥，和 ChatGPT 登录分开。保存后刷新目录再选用途。请核对赠金期限，用尽后可能消耗付费余额。" : (!disabled || enableOnSave) && activeMeta.hint}
        </div>
        <button
          type="button"
          data-testid="provider-save-btn"
          disabled={saving || !!connectCodeInput.trim() || !baseUrl.trim() || (!editingProvider && !apiKey.trim() && activeMeta.presetEndpoint)}
          onClick={() => void handleSubmit()}
          className="btn-primary shrink-0"
        >
          {editingProvider ? <Save className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
          <span>{saving ? "保存中…" : editingProvider ? "更新配置" : "保存配置"}</span>
        </button>
      </div>
    </div>
  );
}
