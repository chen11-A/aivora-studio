import { useEffect, useState } from "react";
import type { StoryFactBinding, StoryFactEvent, StoryFactInput, StoryFactProjection } from "@shared/types/story-facts";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";

export function StoryFactsPanel({ onClose }: { onClose: () => void }) {
  const workspace = useStudioStore((s) => s.workspace);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const [branch, setBranch] = useState("现实");
  const [episodeId, setEpisodeId] = useState(activeEpisodeId ?? "");
  const [shotId, setShotId] = useState("");
  const [kind, setKind] = useState<StoryFactInput["kind"]>("observe_prop");
  const [propId, setPropId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [fromHand, setFromHand] = useState<"left" | "right" | "both">("right");
  const [toHand, setToHand] = useState<"left" | "right" | "both">("left");
  const [factKey, setFactKey] = useState("");
  const [factValue, setFactValue] = useState<"true" | "false" | "unknown">("unknown");
  const [stateLabel, setStateLabel] = useState("");
  const [evidence, setEvidence] = useState("");
  const [order, setOrder] = useState("1");
  const [result, setResult] = useState<StoryFactProjection | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [supersedesId, setSupersedesId] = useState<string | null>(null);
  const [binding, setBinding] = useState<(StoryFactBinding & { shotId: string }) | null>(null);
  const projectId = workspace?.project.id ?? "";
  useEffect(() => {
    if (!projectId || !branch.trim()) return;
    let current = true;
    setResult(null);
    void getDesktopClient().listStoryFacts({ projectId, branch }).then((value) => { if (current) setResult(value); }).catch((err: unknown) => { if (current) setMessage(err instanceof Error ? err.message : String(err)); });
    return () => { current = false; };
  }, [projectId, branch]);
  if (!workspace) return null;
  const shots = workspace.shots.filter((shot) => shot.episodeId === episodeId);
  const characters = workspace.assets.filter((asset) => asset.kind === "character");
  const props = workspace.assets.filter((asset) => asset.kind === "prop");
  const name = (id: string | null) => workspace.assets.find((asset) => asset.id === id)?.name ?? "未知";
  const previewBinding = async () => {
    setBinding(null); setMessage("");
    try { const value = await getDesktopClient().previewStoryFactBinding({ projectId, shotId, branch, beforeOrder: Number(order) }); setBinding({ ...value, shotId }); }
    catch (err) { setMessage(err instanceof Error ? err.message : String(err)); }
  };
  const confirmBinding = async () => {
    if (!binding) return;
    try { await getDesktopClient().saveStoryFactBinding({ projectId, shotId: binding.shotId, branch: binding.branch, beforeOrder: binding.beforeOrder, expectedDigest: binding.digest }); setBinding(null); setMessage("已绑定该镜的事实基线，生成前会重新核对。"); }
    catch (err) { setMessage(err instanceof Error ? err.message : String(err)); }
  };
  const save = async () => {
    setBusy(true); setMessage("");
    try {
      const isProp = ["observe_prop", "transfer_prop", "unknown_prop"].includes(kind);
      const isEmotion = kind === "character_emotion";
      const isRelation = kind === "character_relation";
      const event: StoryFactInput = {
        projectId, episodeId, shotId, branch, storyOrder: Number(order), evidence, kind,
        propId: isProp ? propId : null,
        fromCharacterId: kind === "transfer_prop" || isRelation ? from : null,
        fromHand: kind === "transfer_prop" ? fromHand : null,
        toCharacterId: kind === "observe_prop" || kind === "transfer_prop" || isRelation ? to : null,
        toHand: kind === "observe_prop" || kind === "transfer_prop" ? toHand : null,
        subjectCharacterId: kind === "character_belief" || isEmotion ? to : null,
        factKey: isProp ? "" : factKey,
        factValue: kind === "world_fact" || kind === "character_belief" ? factValue : null,
        ...(isEmotion || isRelation ? { stateLabel: stateLabel.trim() || null } : {}),
        ...(supersedesId ? { supersedesId } : {}),
      };
      const value = await getDesktopClient().appendStoryFact(event);
      setResult(value); setOrder(String(event.storyOrder + 1)); setEvidence(""); setStateLabel(""); setSupersedesId(null); setMessage("已记录作者确认的事件。");
    } catch (err) { setMessage(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  };
  const charSelect = (value: string, set: (v: string) => void) => <select value={value} onChange={(e) => set(e.target.value)}><option value="">选择角色</option>{characters.map((a) => <option key={a.id} value={a.id}>{a.name} · {a.id}</option>)}</select>;
  const handSelect = (value: string, set: (v: "left" | "right" | "both") => void) => <select value={value} onChange={(e) => set(e.target.value as "left" | "right" | "both")}><option value="left">身体左手</option><option value="right">身体右手</option><option value="both">双手</option></select>;
  const revise = (event: StoryFactEvent) => {
    setSupersedesId(event.id); setOrder(String(event.storyOrder)); setEpisodeId(event.episodeId); setShotId(event.shotId); setKind(event.kind);
    setPropId(event.propId ?? ""); setFrom(event.fromCharacterId ?? ""); setTo(event.toCharacterId ?? event.subjectCharacterId ?? "");
    if (event.fromHand && event.fromHand !== "unknown") setFromHand(event.fromHand);
    if (event.toHand && event.toHand !== "unknown") setToHand(event.toHand);
    setFactKey(event.factKey); setFactValue(event.factValue ?? "unknown"); setStateLabel(event.stateLabel ?? ""); setEvidence(event.evidence);
  };
  return <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"><div className="bg-[var(--bg-surface)] rounded-lg p-4 max-w-3xl w-full max-h-[90vh] overflow-auto flex flex-col gap-2">
    <div className="flex justify-between"><h2>作品事实与连戏</h2><button type="button" onClick={onClose}>关闭</button></div>
    <p>按故事发生顺序记录作者确认的事实。原文摘录仅作出处，系统不判断其语义真伪；未知、梦境和角色误信应分别记录。角色说出的话与其真实信念可能不同，目前未单独记录谎言；实际画面仍须人工核对。</p>
    <label>故事分支 <input value={branch} onChange={(e) => { setBranch(e.target.value); setSupersedesId(null); }} /></label>
    <label>事件顺序 <input type="number" min="0" disabled={Boolean(supersedesId)} value={order} onChange={(e) => setOrder(e.target.value)} /></label>
    {supersedesId && <p>正在修订事件 {supersedesId}；旧版本保留在工程中。<button type="button" onClick={() => setSupersedesId(null)}>取消修订</button></p>}
    <label>来源分集 <select value={episodeId} onChange={(e) => { setEpisodeId(e.target.value); setShotId(""); }}><option value="">选择分集</option>{workspace.episodes.map((ep) => <option key={ep.id} value={ep.id}>{ep.title}</option>)}</select></label>
    <label>来源镜头 <select value={shotId} onChange={(e) => setShotId(e.target.value)}><option value="">选择镜头</option>{shots.map((shot) => <option key={shot.id} value={shot.id}>{shot.title}</option>)}</select></label>
    <label>出处原文 <input value={evidence} onChange={(e) => setEvidence(e.target.value)} placeholder="逐字摘自来源剧本或镜头" /></label>
    <label>事件类型 <select value={kind} onChange={(e) => setKind(e.target.value as StoryFactInput["kind"])}><option value="observe_prop">已知持有</option><option value="transfer_prop">交接 / 归还 / 换手</option><option value="unknown_prop">持有未知</option><option value="world_fact">世界事实</option><option value="character_belief">角色所信</option><option value="character_emotion">角色情绪状态</option><option value="character_relation">双人关系弧光</option></select></label>
    {["observe_prop", "transfer_prop", "unknown_prop"].includes(kind) && <label>道具 <select value={propId} onChange={(e) => setPropId(e.target.value)}><option value="">选择道具</option>{props.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.id}</option>)}</select></label>}
    {kind === "transfer_prop" && <label>交出 {charSelect(from, setFrom)} {handSelect(fromHand, setFromHand)}</label>}
    {(kind === "transfer_prop" || kind === "observe_prop") && <label>持有 {charSelect(to, setTo)} {handSelect(toHand, setToHand)}</label>}
    {(kind === "character_belief" || kind === "character_emotion") && <label>角色视角 {charSelect(to, setTo)}</label>}
    {kind === "character_relation" && <><label>关系发起方 {charSelect(from, setFrom)}</label><label>关系对象 {charSelect(to, setTo)}</label></>}
    {(kind === "world_fact" || kind === "character_belief") && <><label>命题 <input value={factKey} onChange={(e) => setFactKey(e.target.value)} /></label><label>取值 <select value={factValue} onChange={(e) => setFactValue(e.target.value as typeof factValue)}><option value="unknown">未知</option><option value="true">为真 / 相信</option><option value="false">为假 / 不相信</option></select></label></>}
    {(kind === "character_emotion" || kind === "character_relation") && <><label>{kind === "character_emotion" ? "情绪维度" : "关系维度"} <input value={factKey} onChange={(e) => setFactKey(e.target.value)} placeholder={kind === "character_emotion" ? "如：内心戒备" : "如：信任度"} /></label><label>当前状态描述 <input value={stateLabel} onChange={(e) => setStateLabel(e.target.value)} placeholder={kind === "character_emotion" ? "如：表面镇定但指尖微颤" : "如：暗中怀疑对方隐瞒真相"} /></label></>}
    <button type="button" disabled={busy} onClick={() => void save()}>确认记录</button>{message && <p role="status">{message}</p>}
    <button type="button" onClick={() => void previewBinding()}>预览所选镜头的事实基线（事件顺序之前）</button>
    {binding && <div><p>{binding.branch} · 事件 {binding.beforeOrder} 之前 · 镜头 {binding.shotId}：{binding.message}</p>{binding.summary.map((item, index) => <p key={`${index}:${item}`}>{item}</p>)}<button type="button" disabled={binding.status === "conflict"} onClick={() => void confirmBinding()}>确认绑定此镜</button></div>}
    <h3>当前分支投影</h3>{result && result.events.length === 0 && <p>尚无事件，道具持有和角色知情均为未知。</p>}{result?.props.map((p) => <p key={p.propId}>{name(p.propId)}：{p.status === "known" ? `${name(p.holderId)} / ${p.hand}` : "未知或冲突"} · 来源 {p.sourceId}</p>)}
    {result?.beliefs.map((b) => <p key={`${b.subjectCharacterId}:${b.factKey}`}>{b.subjectCharacterId ? name(b.subjectCharacterId) : "世界事实"}：{b.factKey} = {b.value} · 来源 {b.sourceId}</p>)}
    {result?.emotions?.map((em) => <p key={`${em.subjectCharacterId}:${em.emotionKey}`}>[情绪] {name(em.subjectCharacterId)} · {em.emotionKey}：{em.stateLabel} · 来源 {em.sourceId}</p>)}
    {result?.relations?.map((rel) => <p key={`${rel.fromCharacterId}:${rel.toCharacterId}:${rel.relationKey}`}>[关系] {name(rel.fromCharacterId)} → {name(rel.toCharacterId)}（{rel.relationKey}）：{rel.stateLabel} · 来源 {rel.sourceId}</p>)}
    {result?.warnings.map((warning) => <p key={warning}>{warning}</p>)}
    <h3>事件与出处</h3>{result?.events.map((event) => <p key={event.id}>{event.storyOrder} · {event.kind} · {event.evidence} · {event.episodeId}/{event.shotId}{event.stale ? " · 来源已变化，待核" : ""} <button type="button" onClick={() => revise(event)}>修订</button></p>)}
    {Boolean(result?.history.length) && <details><summary>查看历史版本</summary>{result?.history.map((event) => <p key={event.id}>{event.storyOrder} · {event.kind} · {event.evidence} · 已由 {event.supersededBy} 修订</p>)}</details>}
  </div></div>;
}
