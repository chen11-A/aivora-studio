import { useRef, useState } from "react";
import type { AuxiliaryActionPreview } from "@shared/types/auxiliary-approval";
import { isMusicProviderModel, type ProviderConfigView } from "@shared/types/provider";
import { AuxiliaryApprovalCard } from "./ExportV3ExtrasPanelApprovalCard";
import { getDesktopClient } from "../../lib/desktop-client";
import { isCurrentStudioSession, studioSessionToken, useStudioStore } from "../../store/useStudioStore";

export function musicChoices(providers: ProviderConfigView[] = []) {
  return providers.flatMap((provider) => [...new Set(provider.models)]
    .filter((modelId) => isMusicProviderModel(provider, modelId))
    .map((modelId) => ({
      providerId: provider.id, name: provider.name, modelId,
      baseUrl: provider.baseUrl, updatedAt: provider.updatedAt,
    })));
}

export function BgmGenerationForm({ projectId, choices, generating, setGenerating }: {
  projectId: string;
  choices: ReturnType<typeof musicChoices>;
  generating: boolean;
  setGenerating: (busy: boolean) => void;
}) {
  const [selection, setSelection] = useState("");
  const [draft, setDraft] = useState("");
  const [preparing, setPreparing] = useState(false);
  const [preview, setPreview] = useState<AuxiliaryActionPreview | null>(null);
  const inFlight = useRef(false);
  const showToast = useStudioStore((s) => s.showToast);
  const choice = selection ? choices[Number(selection)] : undefined;
  const prompt = draft.trim();
  const busy = preparing || generating;

  async function proceed(approval?: AuxiliaryActionPreview) {
    if (!choice || !prompt || busy || inFlight.current) return;
    const session = studioSessionToken();
    if (!isCurrentStudioSession(session, projectId)) return;
    const input = { projectId, providerId: choice.providerId, modelId: choice.modelId, prompt };
    const client = getDesktopClient();
    inFlight.current = true;
    setPreview(null);
    try {
      if (!approval) {
        setPreparing(true);
        const result = await client.prepareAuxiliaryAction({ kind: "music", ...input });
        if (!isCurrentStudioSession(session, projectId)) return;
        if (!result.ok) return showToast(result.message);
        const endpoint = new URL("/v1beta/interactions", choice.baseUrl);
        if (result.preview.kind !== "music" || result.preview.provider !== choice.name || result.preview.modelId !== choice.modelId ||
            result.preview.content !== prompt || !result.preview.approvalId || endpoint.protocol !== "https:" ||
            result.preview.endpoint !== endpoint.href || !Number.isSafeInteger(result.preview.quotedCents) ||
            result.preview.quotedCents <= 0 || !Number.isFinite(result.preview.expiresAt)) {
          return showToast("配乐预览与当前选择不一致，请重新核对。");
        }
        setPreview(result.preview);
        return;
      }
      if (approval.expiresAt <= Date.now()) return showToast("配乐预览已过期，请重新核对。");
      setGenerating(true);
      const result = await client.generateProjectBgm({ ...input, approvalId: approval.approvalId });
      if (!isCurrentStudioSession(session, projectId)) return;
      if (result.projectId !== projectId || (result.workspace && result.workspace.project.id !== projectId)) {
        return showToast("配乐返回的作品不一致，未应用。请先核对任务和账单。");
      }
      if (result.ok && result.workspace) useStudioStore.getState().applyIncomingWorkspace(result.workspace);
      showToast(result.message);
    } catch {
      if (isCurrentStudioSession(session, projectId)) {
        showToast(approval ? "配乐提交结果未知，请先核对任务和账单，避免重复发送。" : "无法获取配乐预览，请检查连接。");
      }
    } finally {
      inFlight.current = false;
      if (approval) setGenerating(false);
      else setPreparing(false);
    }
  }

  return (
    <div className="flex flex-col gap-1.5 rounded-lg bg-[var(--bg-inset)] p-2 text-[11px]">
      <p>生成后先试听，采用后才会更换配乐。</p>
      <select
        aria-label="配乐连接与模型"
        className="input-field w-full text-[11px]"
        value={selection}
        disabled={busy}
        onChange={(event) => { setSelection(event.target.value); setPreview(null); }}
      >
        <option value="">选择配乐连接与模型</option>
        {choices.map((item, index) => (
          <option key={index} value={index}>{item.name} · {item.modelId}</option>
        ))}
      </select>
      <textarea
        aria-label="配乐描述"
        placeholder="描述配乐的风格、情绪和节奏"
        className="input-field text-[11px]"
        value={draft}
        disabled={busy}
        onChange={(event) => { setDraft(event.target.value); setPreview(null); }}
      />
      {preview ? (
        <AuxiliaryApprovalCard preview={preview} disabled={busy} onCancel={() => setPreview(null)} onConfirm={() => void proceed(preview)} />
      ) : (
        <button type="button" className="btn-secondary h-7 text-[11px]" disabled={busy || !choice || !prompt} onClick={() => void proceed()}>
          {preparing ? "准备预览…" : generating ? "正在生成候选…" : "核对发送内容与费用"}
        </button>
      )}
    </div>
  );
}
