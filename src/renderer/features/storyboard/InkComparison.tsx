import { useRef, useState } from "react";
import type { Take } from "@shared/types/domain";
import type { InkProtection } from "@shared/paper-protection";
import { captureWorkspaceReply } from "../../store/studio-session";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";
import { getDesktopClient } from "../../lib/desktop-client";

type Props = { projectId:string; shotId:string; episodeId:string; takeId:string; sha:string; version:number; versions:Take[] };

export function InkComparison({projectId,shotId,episodeId,takeId,sha,version,versions}:Props) {
  const [chosen,setChosen] = useState("");
  const [proof,setProof] = useState<InkProtection>();
  const [message,setMessage] = useState("");
  const [busy,setBusy] = useState(false);
  const form = useRef<HTMLFieldSetElement>(null);
  const reply = captureWorkspaceReply();
  const eligible = versions.filter(t => t.shotId === shotId && t.kind === "video" &&
    t.mediaSha256 && t.mediaSha256 !== sha && !t.rejected && t.versionNumber < version && t.inkProtection !== null);
  const source = eligible.find(t => t.id === chosen);
  const current = proof && source && source.mediaSha256 === proof.sourceSha && source.id === proof.sourceTakeId ? proof : undefined;

  async function compare(confirm?:InkProtection) {
    if (!source?.mediaSha256 || busy) return;
    const active = () => reply.active() && form.current && useStudioStore.getState().activeEpisodeId === episodeId &&
      useStudioStore.getState().activeShotId === shotId;
    setBusy(true);
    setMessage("");
    try {
      if (!await flushPendingSaves() || !active()) throw Error("请先保存并核对本镜。");
      const res = await getDesktopClient().retakeVideoSegment({projectId,shotId,inSec:0,outSec:0,
        paperComparison:{episodeId,takeId,sha,sourceTakeId:source.id,sourceSha:source.mediaSha256,confirm}});
      if (!active()) return;
      setMessage(res.message);
      setProof(res.ok ? res.inkProtection : undefined);
      if (res.ok && res.workspace) reply.apply(res.workspace);
    } catch (err) {
      setProof(undefined);
      setMessage(err instanceof Error ? err.message : "无法比对两版原片。");
    } finally { setBusy(false); }
  }

  return <fieldset disabled={busy} ref={form} className="space-y-2">
    <p>此版缺少前段保护记录。请选同镜补拍前的底片，以本镜表演单及解码结果核对前段。只支持未裁切、同长、原速的 24 帧/秒短片。</p>
    {!eligible.length ? <p>没有可核对的早期版本，纸面合成已暂停。</p> : <>
      <select aria-label="补拍前底片" className="bg-[var(--bg-inset)]" value={chosen}
        onChange={e => { setChosen(e.target.value); setMessage(""); setProof(undefined); }}>
        <option value="">请选择原片</option>
        {eligible.map(t => <option value={t.id} key={t.id}>v{t.versionNumber} · {t.mediaSha256?.slice(0,10)}</option>)}
      </select>
      <button type="button" className="border rounded p-1" disabled={!source} onClick={()=>void compare()}>仅本机比对</button>
      {current && <div className="space-x-2">
        <span>v{source?.versionNumber} → v{version}，保护第 0–{current.endExclusive-1} 帧，全片共 {current.count} 帧。</span>
        <button type="button" className="border rounded p-1" onClick={()=>void compare(current)}>确认底片与保护范围，登记依据</button>
        <button type="button" onClick={()=>{setProof(undefined);setMessage("已取消，未写入。");}}>取消</button>
      </div>}
    </>}
    <output className="block" role="status">{busy ? "正在逐帧比对…" : message}</output>
  </fieldset>;
}
