import { useEffect, useRef, useState } from "react";
import { buildDirectorShotAssistantConnection } from "@shared/director-assistant-context";
import { supportsRepairSheet } from "@shared/director-repair-sheet";
import type { DirectorShotAssistantRequest, RepairSheetPreview } from "@shared/director-v33-types";
import type { ModelCenterSnapshot } from "@shared/types/provider";
import type { Take } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves } from "../../store/useStudioStore";

type Preview = Extract<RepairSheetPreview, { ok: true }>;
type Approval = NonNullable<DirectorShotAssistantRequest["attachRepairSheet"]>;

export function useRepairSheet(input: {
  projectId: string; target: Take | null | undefined; modelCenter: ModelCenterSnapshot | null;
  feedbackId?: string | null;
  open: boolean; busy: boolean; approvedContext: string; question: string; history: string;
}) {
  const { target, projectId, modelCenter, open, approvedContext, busy } = input;
  const approvedRoute = modelCenter?.routing.script;
  const approvedConnection = modelCenter ? buildDirectorShotAssistantConnection(modelCenter) : "";
  const available = supportsRepairSheet(modelCenter) && !!approvedContext && !!target?.mediaSha256;
  const key = JSON.stringify([projectId, target?.id, target?.versionNumber, target?.mediaSha256,
    input.feedbackId, approvedContext, approvedRoute, approvedConnection, available, open]);
  const [chosen, setChosen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [zoom, setZoom] = useState(false);
  const [preview, setPreview] = useState<(Preview & { key: string }) | null>(null);
  const [loaded, setLoaded] = useState("");
  const [consent, setConsent] = useState("");
  const active = useRef(0);
  const generation = active.current;
  const current = preview?.key === key ? preview : null;
  const ready = Boolean(current && current.previewId === loaded && available);
  const consentKey = JSON.stringify([current?.previewId, input.question.trim(), input.history]);
  const checked = ready && consent === consentKey;
  const live = useRef({ key, checked, consentKey });
  live.current = { key, checked, consentKey };

  function clear() {
    active.current++;
    setPending(false);
    setPreview(null);
    setLoaded("");
    setConsent("");
    setError("");
    setZoom(false);
  }
  function cancel() {
    clear();
    setChosen(false);
  }
  useEffect(() => {
    clear();
    return () => { active.current++; };
  }, [key]);
  useEffect(() => { setConsent(""); }, [consentKey]);

  async function prepare() {
    if (!available || !target || !approvedRoute || busy || pending) return;
    clear();
    const request = active.current;
    setChosen(true);
    setPending(true);
    const stale = () => request !== active.current || live.current.key !== key;
    try {
      if (!(await flushPendingSaves())) throw new Error("请先完成本地保存。");
      if (stale()) return;
      const result = await getDesktopClient().directorPrepareRepairSheetV33({
        projectId, shotId: target.shotId, candidateTakeId: target.id, approvedRoute, approvedConnection, approvedContext,
        ...(input.feedbackId ? { feedbackId: input.feedbackId } : {}),
      });
      if (stale()) return;
      if (!result.ok) throw new Error(result.message);
      const { evidence } = result;
      if (evidence.takeId !== target.id || evidence.mediaSha256 !== target.mediaSha256 ||
          evidence.versionNumber !== target.versionNumber || !result.imageUrl.startsWith("data:image/jpeg;base64,")) {
        throw new Error("视频或拼图不匹配，请重新预览。");
      }
      setPreview({ ...result, key });
    } catch (e) {
      if (!stale()) setError(e instanceof Error ? e.message : "预览失败，请重试。");
    } finally {
      if (!stale()) setPending(false);
    }
  }

  function consume(): Approval | undefined {
    if (!chosen) return undefined;
    if (!current || !checked || !live.current.checked || live.current.key !== key ||
        live.current.consentKey !== consentKey || active.current !== generation) {
      throw new Error("请查看当前版本拼图并明确同意后再发送。");
    }
    const { takeId, versionNumber, mediaSha256, sheetSha256 } = current.evidence;
    clear();
    return { previewId: current.previewId, takeId, versionNumber, mediaSha256, sheetSha256, approved: true };
  }

  const view = target && (
    <div className="flex min-w-0 flex-col gap-2">
      {available ? <button type="button" data-testid="btn-prepare-repair-sheet" className="btn-secondary"
        disabled={busy || pending} onClick={() => void prepare()}>
        {pending ? "本地取帧中…" : `预览 v${target.versionNumber} 动作拼图（仅本地）`}
      </button> : <span>查看动作拼图需可校验的视频和支持图片输入的 ChatGPT 账号模型。</span>}
      {current && <>
        <div className="max-h-96 overflow-auto rounded bg-black">
          <img key={current.previewId} data-testid="repair-sheet-preview" alt={`返修视频 v${target.versionNumber} 动作拼图`}
            className={zoom ? "max-w-none" : "w-full object-contain"} src={current.imageUrl}
            onLoad={({ currentTarget }) => {
              if (currentTarget.naturalWidth > 0 && currentTarget.naturalHeight > 0) {
                setLoaded(current.previewId);
                setError("");
              }
            }}
            onError={() => { setLoaded(""); setConsent(""); setError("预览图无法显示，请重新取帧。"); }} />
        </div>
        <button className="text-[var(--accent-primary-text)]" type="button" onClick={() => setZoom(!zoom)}>
          {zoom ? "适应宽度" : "查看原图"} · 源片时间从左到右、从上到下
        </button>
        <label className="flex items-start gap-2">
          <input type="checkbox" data-testid="checkbox-assistant-attach-sheet" disabled={!ready || busy}
            checked={checked} onChange={e => setConsent(e.target.checked ? consentKey : "")} />
          <span>同意本次把 v{target.versionNumber} 的 {current.evidence.timesSec.length} 帧拼图和下方文字发给 ChatGPT · {approvedRoute?.modelId}。不含视频或声音。</span>
        </label>
      </>}
      {error && <p role="alert">{error}</p>}
      {chosen && <button type="button" className="btn-ghost" disabled={busy} onClick={cancel}>取消拼图，改为只发文字</button>}
    </div>
  );
  return { view, chosen, blocked: chosen && !checked, consume, cancel };
}
