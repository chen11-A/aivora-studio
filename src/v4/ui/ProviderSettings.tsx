import { KeyRound, Server, ShieldAlert, Sliders, Wrench, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { DesktopRequest, DesktopResponse } from "../app/contracts";
import {
  compatibleRouteChoices as listedRouteChoices,
  compatibleRouteDraftReason as routeDraftReason,
  type ModelTask,
  type ProviderSettingsRequest,
  type ProviderSettingsView,
} from "../app/provider-settings-contract";
import type { FundingTier } from "../providers";

const tasks: Record<ModelTask, string> = {
  director: "导演 / 剧本",
  image: "参考生图",
  video: "视频生成",
  voice: "配音",
  "speech-alignment": "语音对齐",
  vision: "视觉观察",
};

const tierLabels: Record<FundingTier, string> = {
  tier1_zero_paid: "Tier 1 · 零付费技术隔离账户（待独立核验）",
  tier2_isolated_grant: "Tier 2 · 独立赠金账户（本地额度双保险）",
  tier3_unverified: "Tier 3 · 未验证付费风险（赠金模式下阻断）",
};

export function ProviderSettings({ close, canConfigureMedia }: { close(): void; canConfigureMedia: boolean }) {
  const [media, setMedia] = useState<Extract<DesktopResponse, { kind: "mediaDoctor" }>>();
  const [mediaMessage, setMediaMessage] = useState("");
  const [comfyOrigin, setComfyOrigin] = useState("http://127.0.0.1:8188");
  const [comfyResult, setComfyResult] = useState<Extract<DesktopResponse, { kind: "comfyDoctor" }>>();
  const [comfyStatus, setComfyStatus] = useState("");
  const [state, setState] = useState<ProviderSettingsView>();
  const [provider, setProvider] = useState<"google" | "openai" | "volcengine">("google");
  const [label, setLabel] = useState("");
  const [remoteProjectId, setRemoteProjectId] = useState("");
  const [key, setKey] = useState("");
  const [limits,setLimits] = useState<Record<string,string>>({});
  const [busy, setBusy] = useState(false);
  const [paired,setPaired]=useState(false);
  const [status, setStatus] = useState("");

  async function request(message: ProviderSettingsRequest | Extract<DesktopRequest,{kind:"importConnection"}>) {
    setBusy(true);
    setStatus("");
    try {
      const result = await window.aivoraV4.request(message);
      if (result.kind === "providerSettings") setState(result.settings);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void window.aivoraV4.request({ kind: "providerSettings" }).then((result) => {
      if (result.kind === "providerSettings") setState(result.settings);
    }).catch((error) => setStatus(String(error)));
  }, []);

  const totals = state?.ledgerTotals;
  const grantOnly = state?.grantOnlyMode !== false;

  return (
    <div className="settings-backdrop">
      <section className="panel provider-settings" role="dialog" aria-label="模型与账户设置" aria-modal="true">
        <p>连接可选。Google、OpenAI、火山方舟分别使用本应用的 API 配置和账本。ChatGPT / Grok 会员授权未接通，不读取其他应用登录。Flow 等网页任务请在镜头候选中手工核单。</p>
        <div className="row between">
          <h2><Sliders size={15} strokeWidth={1.75} aria-hidden="true" /> 模型与账户</h2>
          <button onClick={close}><X size={15} strokeWidth={1.75} aria-hidden="true" /> 关闭设置</button>
        </div>

        <p className="hint alert-banner" role="status">
          <ShieldAlert size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>
            {grantOnly
              ? "远程模型授权与赠金-only 资金证据未核实；远程派发已关闭。发现模型仅查询官方列表，不产生生成任务，不代表模型可用或免费。"
              : "仅赠金模式已关闭。自动编导整次确认，其他付费操作单独核价。实际余额以 API 账单为准。"}
          </span>
        </p>

        <div className="row between wrap">
          <span className="badge">
            <KeyRound size={13} strokeWidth={1.75} aria-hidden="true" />
            {state?.secureStorage ? "系统密钥库可用" : state ? "系统密钥库不可用，不会保存密钥" : "正在检测系统密钥库"}
          </span>
          {state && (
            <label className="row">
              <input
                type="checkbox"
                aria-label="强制仅使用赠金模式"
                checked={grantOnly}
                disabled={busy}
                onChange={(e) => void request({ kind: "setRuntimePolicy", grantOnlyMode: e.target.checked })}
              />
              <span>
                强制仅用赠金
              </span>
            </label>
          )}
        </div>

        {totals && <p className="hint">本机账本共预留 ${(totals.heldMicrosUsd / 1e6).toFixed(4)}，已核销 ${(totals.settledMicrosUsd / 1e6).toFixed(4)}。预留按费用上限记录，实际扣款以服务商账单为准。</p>}
        <div className="row wrap">
          <label><input type="checkbox" checked={paired} disabled={busy} onChange={e=>setPaired(e.target.checked)}/> 同一文本含 OpenAI 和 Google 两条连接</label>
          {(["v3-google","v3-openai","file-openai","file-google"] as const).map(origin=>
            <button key={origin} disabled={busy||!state?.secureStorage||state.accounts.some(a=>a.scope.provider===(origin.endsWith("-google")?"google":"openai"))}
              onClick={()=>void request({kind:"importConnection",origin:paired && origin==="file-google"?"file-pair-google":
                paired && origin==="file-openai"?"file-pair-openai":origin})}>
              {origin==="v3-google"?"迁移旧版 Google 视频":origin==="v3-openai"?"迁移旧版 OpenAI":origin==="file-google"?"从文件导入 Google 视频连接":"从文件导入 OpenAI 项目密钥"}
            </button>)}
        </div>
        <p className="hint">{paired?"两条各占一行，可有空行。每次只导入所点的服务，另一条不保存。":""}只添加尚未配置的官方连接。导入后请查询模型并选择用途，费用与额度另核。OpenAI 使用项目密钥所属项目。原文件保留。</p>
        <div className="welcome-grid">
          <label className="field">
            服务商
            <select aria-label="服务商" value={provider} disabled={busy} onChange={(e) => { setKey(""); setRemoteProjectId(""); setLabel(""); setStatus(""); setProvider(e.target.value as typeof provider); }}>
              <option value="google">Google Gemini</option>
              <option value="openai">OpenAI</option>
              <option value="volcengine">火山方舟 Seedance</option>
            </select>
          </label>
          <label className="field">
            账户名称
            <input aria-label="账户名称" placeholder="例如：主创赠金号" value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          {provider === "openai" && (
            <label className="field">
              OpenAI 项目 ID
              <input aria-label="OpenAI 项目 ID" placeholder="proj_..." value={remoteProjectId} onChange={(e) => setRemoteProjectId(e.target.value)} />
            </label>
          )}
          <label className="field">
            API 密钥
            <input
              aria-label="API 密钥"
              type="password"
              autoComplete="off"
              placeholder="输入服务商 API Key（仅加密存入系统密钥库）"
              key={provider} value={key}
              onChange={(e) => setKey(e.target.value)}
            />
          </label>
        </div>

        <div className="row">
          <button
            className="primary"
            disabled={busy || !state?.secureStorage || !label.trim() || !key.trim() || (provider === "openai" && !remoteProjectId.trim())}
            onClick={() => {
              void request({
                kind: "saveProviderAccount",
                provider,
                label,
                apiKey: key,
                remoteProjectId: provider === "openai" ? remoteProjectId : undefined,
              });
              setKey("");
            }}
          >
            保存至系统密钥库
          </button>
        </div>

        {state?.accounts.map((account) => {
          const accSpent = (account.heldMicrosUsd ?? 0) + (account.settledMicrosUsd ?? 0);
          return (
            <article className="account-card" key={account.scope.accountId}>
              <div className="row between wrap">
                <strong>{account.label} · {account.scope.provider}</strong>
                <div className="row wrap">
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm("只查询官方模型目录，不提交生成任务，继续？")) {
                        void request({ kind: "discoverProviderModels", accountId: account.scope.accountId });
                      }
                    }}
                  >
                    查询官方模型
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm("移除本机保存的此账户密钥与路由？")) {
                        void request({ kind: "removeProviderAccount", accountId: account.scope.accountId });
                      }
                    }}
                  >
                    移除本机账户
                  </button>
                </div>
              </div>
              <p className="hint">
                {account.checkedAt ? `${account.models.length} 个目录模型 · 仅已列出，未验证生成权限` : "未查询目录"}
                {" · "}{account.fundingTier === "tier3_unverified" ? "本账户" : "本结算范围"}预留与已核销合计 <span className="num">${(accSpent / 1_000_000).toFixed(4)}</span>
              </p>
              <label className="field">
                隔离赠金本机上限（美元，仅作限制）
                <input type="number" min="0" step="0.01" value={limits[account.scope.accountId] ?? String((account.grantCeilingMicrosUsd ?? 0)/1e6)}
                  onChange={e=>setLimits({...limits,[account.scope.accountId]:e.target.value})}/>
              </label>
              <label className="field">
                资金隔离等级（仅登记，不证明免费或授权扣费）
                <select
                  aria-label={`${account.label} 资金等级`}
                  value={account.fundingTier ?? "tier3_unverified"}
                  disabled={busy}
                  onChange={(e) => {
                    const tier = e.target.value as FundingTier;
                    void request({
                      kind: "setAccountFundingPolicy",
                      accountId: account.scope.accountId,
                      fundingTier: tier,
                      grantCeilingMicrosUsd: tier === "tier2_isolated_grant" ? Math.floor(Number(limits[account.scope.accountId] ?? (account.grantCeilingMicrosUsd ?? 0)/1e6)*1e6) : 0,
                    });
                  }}
                >
                  {Object.entries(tierLabels).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </label>
            </article>
          );
        })}

        <div className="stack-8">
          <h2>任务模型路由</h2>
          <p className="hint">仅列出已实现对应任务适配器的供应商及其目录模型，并自动过滤已退役型号。</p>
          <div className="routes-grid">
            {Object.entries(tasks).map(([task, name]) => {
              const modelTask = task as ModelTask;
              const route = state?.routes.find((item) => item.task === task);
              const accounts = state?.accounts ?? [];
              const reason = route ? routeDraftReason(accounts, route) : null;
              const value = route ? (reason ? "saved-incompatible" : JSON.stringify([route.accountId, route.modelId])) : "";
              return (
                <label className="field" key={task}>
                  {name}
                  <select
                    aria-label={`${name} 模型`}
                    value={value}
                    disabled={busy}
                    onChange={(e) => {
                      if (!e.target.value) {
                        void request({ kind: "clearProviderRoute", task: modelTask });
                        return;
                      }
                      if (e.target.value === "saved-incompatible") return;
                      const [accountId, modelId] = JSON.parse(e.target.value) as [string, string];
                      void request({ kind: "chooseProviderRoute", task: modelTask, accountId, modelId });
                    }}
                  >
                    <option value="">未配置（不可派发）</option>
                    {reason && route && (
                      <option value="saved-incompatible" disabled>
                        原配置：{accounts.find((a) => a.scope.accountId === route.accountId)?.label ?? route.accountId} · {route.modelId}（{reason}；不可派发）
                      </option>
                    )}
                    {listedRouteChoices(accounts, modelTask).map(({ account, model }) => (
                      <option key={JSON.stringify([account.scope.accountId, model.id])} value={JSON.stringify([account.scope.accountId, model.id])}>
                        {account.label} · {model.id}（仅目录）
                      </option>
                    ))}
                  </select>
                  {reason && <small>保留旧路由草稿；请明确改选或清除。</small>}
                </label>
              );
            })}
          </div>
        </div>

        <details>
          <summary><Wrench size={14} strokeWidth={1.75} aria-hidden="true" /> 本地媒体工具（外部 FFmpeg）</summary>
          <p className="hint">桌面软件需要 FFmpeg 与 FFprobe。外部安装、PATH 或明确指定可执行文件均可；不会自动联网下载工具。更换路径应先关闭工程。</p>
          <div className="row wrap">
            {(["checkMediaTools", "configureMediaTools", "resetMediaTools"] as const).map((kind) => (
              <button
                key={kind}
                disabled={busy || (kind !== "checkMediaTools" && !canConfigureMedia)}
                onClick={() => {
                  setBusy(true);
                  setMediaMessage("");
                  void window.aivoraV4.request({ kind }).then((response) => {
                    if (response.kind === "mediaDoctor") setMedia(response);
                  }).catch((e) => setMediaMessage(e instanceof Error ? e.message : String(e))).finally(() => setBusy(false));
                }}
              >
                {kind === "checkMediaTools" ? "检查本地媒体工具" : kind === "configureMediaTools" ? "选择 FFmpeg / FFprobe" : "恢复默认媒体工具"}
              </button>
            ))}
          </div>
          {media && (
            <div className="stack-8" data-testid="media-doctor">
              <strong>{media.result.message}</strong>
              <small className="tabular">FFmpeg：{media.result.paths.ffmpegPath} · {media.result.versions.ffmpeg}</small>
              <small className="tabular">FFprobe：{media.result.paths.ffprobePath} · {media.result.versions.ffprobe}</small>
              <div className="row wrap">
                {media.result.checks.map((item) => (
                  <small key={item.name}>{item.passed ? "✓" : "✗"} {item.name} · </small>
                ))}
              </div>
            </div>
          )}
          {mediaMessage && <p role="alert">{mediaMessage}</p>}
        </details>

        <details>
          <summary><Server size={14} strokeWidth={1.75} aria-hidden="true" /> 本机 ComfyUI 诊断（可选）</summary>
          <p className="hint">仅连接明确选择的本机环回地址，读取安装节点和设备元数据。不安装插件、下载模型或提交工作流，不证明 GPU 推理可用。</p>
          <div className="row wrap">
            <input aria-label="本机 ComfyUI 地址" value={comfyOrigin} onChange={(e) => { setComfyOrigin(e.target.value); setComfyResult(undefined); }} />
            <button
              disabled={busy}
              onClick={() => {
                if (!window.confirm("仅查询本机 ComfyUI 安装元数据，继续？")) return;
                setBusy(true);
                setComfyStatus("");
                setComfyResult(undefined);
                void window.aivoraV4.request({ kind: "inspectComfy", origin: comfyOrigin.trim() }).then((response) => {
                  if (response.kind === "comfyDoctor") setComfyResult(response);
                }).catch((e) => setComfyStatus(e instanceof Error ? e.message : String(e))).finally(() => setBusy(false));
              }}
            >
              检查本机 ComfyUI
            </button>
          </div>
          {comfyResult && (
            <p className="tabular">版本 {comfyResult.version} · {comfyResult.nodeCount} 个可审查节点 · {comfyResult.devices.length} 个报告设备 · 仅元数据，未验证推理</p>
          )}
          {comfyStatus && <p role="alert">{comfyStatus}</p>}
        </details>

        {status && <p role="alert">{status}</p>}
      </section>
    </div>
  );
}
