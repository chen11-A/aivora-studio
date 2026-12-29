import { useEffect, useRef, useState } from "react";
import { detectFirstFrameCriticalChecks, FIRST_FRAME_CRITICAL_LABELS, type FirstFrameCriticalKind } from "@shared/first-frame-critical";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { isCurrentStudioSession, studioSessionToken, useStudioStore } from "../../store/useStudioStore";

export function FirstFrameCriticalPanel({ workspace, shot }: { workspace: ProjectWorkspace; shot: Shot }) {
  const conditions = detectFirstFrameCriticalChecks(shot, workspace.episodes.find((ep) => ep.id === shot.episodeId));
  const [preview, setPreview] = useState<{ digest: string; mediaPath: string; conditions: FirstFrameCriticalKind[] } | null>(null);
  const [checked, setChecked] = useState<FirstFrameCriticalKind[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [message, setMessage] = useState("");
  const key = JSON.stringify([workspace.project.id, shot.id, shot.visualPrompt, shot.sourceSpan, shot.selectedImageTakeId,
    workspace.episodes.find((ep) => ep.id === shot.episodeId)?.scriptText, workspace.takes.find((take) => take.id === shot.selectedImageTakeId)]);
  const liveKey = useRef(key); liveKey.current = key;
  useEffect(() => { setPreview(null); setChecked([]); setLoaded(false); setMessage(""); }, [key]);
  if (!conditions.length) return <p className="text-[10px] text-[var(--text-muted)]">未从镜头文字检出明确门、手、铃条件；画面一致性仍需人工检查。</p>;
  const client = getDesktopClient();
  const prepare = async () => {
    const session = studioSessionToken(), projectId = workspace.project.id;
    const res = await client.prepareFirstFrameCriticalReview({ projectId, shotId: shot.id });
    if (!isCurrentStudioSession(session, projectId) || liveKey.current !== key) return;
    setMessage(res.message); setChecked([]); setLoaded(false);
    if (res.ok && res.digest && res.mediaPath) setPreview({ digest: res.digest, mediaPath: res.mediaPath, conditions: res.conditions });
  };
  const confirm = async () => {
    if (!preview || !loaded || preview.conditions.some((item) => !checked.includes(item))) return;
    const session = studioSessionToken(), projectId = workspace.project.id;
    const res = await client.confirmFirstFrameCriticalReview({ projectId, shotId: shot.id, acknowledged: checked, expectedDigest: preview.digest });
    if (!isCurrentStudioSession(session, projectId) || liveKey.current !== key) return;
    setMessage(res.message);
    if (res.ok) { setPreview(null); setChecked([]); useStudioStore.getState().showToast(res.message); }
  };
  return <section className="border rounded-md p-2" aria-label="首帧关键条件核验">
    <p>首帧有 {conditions.length} 项关键条件待核；未核验或输入变化时不派发付费视频。</p>
    <button type="button" className="btn-secondary" onClick={() => void prepare()}>打开当前首帧逐项核验</button>
    {preview && <div>
      <img src={`${client.mediaUrl(workspace.project.id, preview.mediaPath)}?review=${preview.digest}`} alt="待核验的当前采用首帧" onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} />
      {preview.conditions.map((condition) => <label key={condition} className="block"><input type="checkbox" checked={checked.includes(condition)} onChange={(event) => setChecked((items) => event.target.checked ? [...items, condition] : items.filter((item) => item !== condition))} /> {FIRST_FRAME_CRITICAL_LABELS[condition]}</label>)}
      <button type="button" disabled={!loaded || preview.conditions.some((condition) => !checked.includes(condition))} onClick={() => void confirm()}>确认已人工核对以上条件</button>
    </div>}
    {message && <p role="status">{message}</p>}
  </section>;
}
