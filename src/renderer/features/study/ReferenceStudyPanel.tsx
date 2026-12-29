import { useEffect, useRef, useState } from "react";
import type { ProjectWorkspace } from "@shared/types/domain";
import {
  initialStudyEdit, studyDraft, studyInterval, validStudyEdit,
  type StudyDraft, type StudyEdit, type StudyNote, type StudyRequest, type StudyResult, type StudyScan, type StudySource,
} from "@shared/reference-study";
import { getDesktopClient } from "../../lib/desktop-client";
import { captureWorkspaceReply, studioSessionToken } from "../../store/studio-session";
import { StudyTimeline } from "./StudyTimeline";
import { sameMeasurement, studyCoverage } from "./study-coverage";

type Props = { workspace: ProjectWorkspace; onDraft: (input: StudyDraft, note: StudyNote) => void; onNotes?: (notes: StudyNote[]) => void };
type Session = { id: string; scan: StudyScan; base: StudyEdit; edit: StudyEdit; undo: StudyEdit[] };

export function ReferenceStudyPanel(props: Props) {
  const { workspace } = props;
  if (workspace.readOnlyReason) return <p>请在正常打开的作品副本中进行本机拉片。</p>;
  return <Notebook key={JSON.stringify([studioSessionToken(), workspace.project.id, workspace.dirPath])} {...props} />;
}

function release(projectId: string, token: string) {
  try {
    void getDesktopClient().referenceStudy({ projectId, action: "release", token }).catch(() => {});
  } catch { /* The main process expires an idle selection even after a disconnect. */ }
}

function Notebook({ workspace, onDraft, onNotes }: Props) {
  const projectId = workspace.project.id;
  const [rights, setRights] = useState(false);
  const [source, setSource] = useState<StudySource>();
  const [start, setStart] = useState("0");
  const [end, setEnd] = useState("");
  const [notes, setNotes] = useState<StudyNote[]>([]);
  const [filter, setFilter] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [opened, setOpened] = useState<StudyNote>();
  const [session, setSession] = useState<Session>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const mounted = useRef(true);
  const token = useRef<string | undefined>(undefined);
  const dirty = Boolean(session && JSON.stringify(session.edit) !== JSON.stringify(session.base));
  const validRange = Boolean(source && start.trim() && end.trim() && Number(start) >= 0 &&
    Number(end) <= source.duration && Number(end) > Number(start) && Number(end) - Number(start) <= 60 + 1e-7);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (token.current) release(projectId, token.current);
    };
  }, [projectId]);

  async function call(request: StudyRequest, receive: (reply: StudyResult) => void) {
    if (running.current) return;
    const workspaceReply = captureWorkspaceReply();
    const live = () => mounted.current && workspaceReply.active();
    running.current = true;
    setBusy(true);
    setMessage("");
    try {
      const reply = await getDesktopClient().referenceStudy(request);
      if (!live()) {
        if (reply.state === "picked") release(projectId, reply.source.token);
        return;
      }
      if (reply.state === "error") setMessage(reply.message);
      else if (reply.state !== "cancelled") {
        if (reply.state === "notes") onNotes?.(reply.notes);
        receive(reply);
      }
    } catch {
      if (live()) setMessage("本机拉片操作未完成，请检查桌面连接并刷新笔记。");
    } finally {
      running.current = false;
      if (live()) setBusy(false);
    }
  }

  function refresh() {
    void call({ projectId, action: "list" }, reply => {
      if (reply.state === "notes") { setNotes(reply.notes); setLoaded(true); }
    });
  }
  function discardAllowed() {
    return !dirty || window.confirm("当前拉片还有未保存的更改。放弃更改并继续？");
  }
  function clear() {
    if (token.current) release(projectId, token.current);
    token.current = undefined;
    setSource(undefined);
    setOpened(undefined);
    setSession(undefined);
    setRights(false);
    setMessage("");
  }
  function pick(previous?: StudyNote) {
    if (!rights || !discardAllowed()) return;
    void call({ projectId, action: "pick", permitted: true, expectedSha: previous?.evidence.sha256 }, reply => {
      if (reply.state !== "picked") return;
      token.current = reply.source.token;
      setSource(reply.source);
      setOpened(previous);
      setSession(undefined);
      setStart(String(previous?.evidence.start ?? 0));
      setEnd(String(previous?.evidence.end ?? Math.min(10, reply.source.duration)));
      setRights(false);
    });
  }
  function analyze() {
    if (!source || !validRange || !discardAllowed()) return;
    void call({ projectId, action: "scan", token: source.token, start: Number(start), end: Number(end) }, reply => {
      if (reply.state !== "scanned") return;
      const scan = reply.scan;
      const candidates = notes.filter(n => sameMeasurement(n, scan));
      const resume = opened && sameMeasurement(opened, scan) ? opened : candidates.length === 1 ? candidates[0] : undefined;
      const base = resume?.edit ?? initialStudyEdit(scan);
      setOpened(resume);
      if (resume) setMessage("底片、窗口和测量数据一致，已恢复该笔记。修改后保存将更新这条笔记。");
      else if (candidates.length > 1) setMessage("有多条同区间笔记，请从下方指定一条重新校对，避免重复保存。");
      else if (opened) setMessage("当前选段或逐帧测量不同，已另起笔记。旧记录保持不变。");
      setSession({ id: reply.scanId, scan, base, edit: base, undo: [] });
    });
  }
  function change(next: StudyEdit, confirm = false) {
    setMessage("");
    const shots = next.shots.map((shot, i) => {
      const key = shot.keyframe;
      if (key !== undefined && (key < shot.frame || key >= (next.shots[i + 1]?.frame ?? Infinity)))
        return { ...shot, keyframe: undefined };
      return shot;
    });
    setSession(prev => prev && { ...prev, edit: { ...next, shots, confirmed: confirm },
      undo: [...prev.undo.slice(-29), prev.edit] });
  }
  function save() {
    if (!session || !source) return;
    if (!opened && notes.some(n => sameMeasurement(n, session.scan))) {
      setMessage("同一选段已有相同测量的记录，请重选该笔记后校对。"); return;
    }
    const existing = opened ? { id: opened.id, revision: opened.revision } : undefined;
    void call({ projectId, action: "save", scanId: session.id, token: source.token, edit: session.edit, existing }, reply => {
      if (reply.state !== "notes" || !reply.saved) return;
      setNotes(reply.notes);
      setLoaded(true);
      setOpened(reply.saved);
      setSession({ ...session, base: reply.saved.edit, edit: reply.saved.edit, undo: [] });
      setMessage(reply.saved.edit.confirmed ? "已保存确认。可在本机笔记中将技法带入草稿。" : "已保存为本机笔记，尚未确认。");
    });
  }
  function manage(note: StudyNote, action: "remove" | "withdraw" | "draft") {
    if (dirty && note.id === opened?.id) return;
    if (action === "remove" && !window.confirm("删除这条本机笔记？关联技法将停止提案。已写入分镜的内容和原片不变。")) return;
    void call({ projectId, action, id: note.id, revision: note.revision }, reply => {
      if (reply.state === "draft") {
        onDraft(reply.draft, note);
        setMessage("已带入技法草稿。没有发送或应用到镜头。");
      }
      if (reply.state !== "notes") return;
      setNotes(reply.notes);
      if (note.id === opened?.id) {
        const updated = reply.notes.find(n => n.id === note.id);
        if (updated && session) setSession({ ...session, edit: updated.edit, base: updated.edit, undo: [] });
        else if (!updated) clear();
        setOpened(updated);
      }
      setMessage((action === "withdraw" ? "已撤回本条确认。" : "已删除本机笔记。") + "已带出的草稿或技法须另行处理。");
    });
  }

  const edit = session?.edit;
  const approved = session && edit && validStudyEdit(session.scan, { ...edit, confirmed: true });
  const coverage = session && source && loaded ? studyCoverage(notes, session.scan, source.duration) : undefined;
  const following = coverage?.next;
  const term = filter.trim().toLocaleLowerCase();
  const filtered = term ? notes.filter(n => n.edit.confirmed &&
    [n.edit.technique, n.edit.condition, n.edit.counterexample].some(line => line.toLocaleLowerCase().includes(term))) : notes;
  return <details className="space-y-2 border-t pt-2 text-sm" data-testid="reference-study" onToggle={e => {
    if (e.target === e.currentTarget && e.currentTarget.open && !loaded) refresh();
    if (!e.currentTarget.open) e.currentTarget.querySelector("audio")?.pause();
  }}>
    <summary className="cursor-pointer font-semibold">本机拉片 · 从参考片提炼技法</summary>
    <p>只读本地原片，不上传、不加入素材库。本机分析许可不含云分析、生成引用或分享。画面与声音仅供本次查看。笔记按作品副本隔离，不随项目打包。</p>
    <span role="status">{busy ? "正在处理，请稍候…" : message}</span>
    <fieldset className="min-w-0 space-y-2" disabled={busy}>
      <label className="block"><input type="checkbox" checked={rights} onChange={e => setRights(e.target.checked)} />
        我有权在本机分析本次所选视频</label>
      <div className="flex flex-wrap gap-1">
        <button type="button" className="btn-secondary" disabled={!rights} onClick={() => pick()}>
          {source ? "另选原片" : "选择本地参考片"}</button>
        {source && <button type="button" className="btn-secondary"
          onClick={() => { if (discardAllowed()) clear(); }}>关闭原片</button>}
        <button type="button" className="btn-secondary" onClick={refresh}>刷新本机笔记</button>
      </div>
      <p>MP4、MOV、M4V、WebM、MKV · 最大 2 GiB。每次最多 60 秒、4096 帧、16 MiB 缩略图。闲置一小时后须重选。</p>
      {source && <section className="space-y-2">
        <p>原片 {source.shortHash} · {source.width}×{source.height} · {source.duration.toFixed(3)} 秒 ·
          {source.hasAudio ? "有音轨" : "无音轨"}{opened && !session ? " · 已匹配原片，请分析原区间恢复笔记。" : ""}</p>
        <div className="flex flex-wrap items-center gap-2">
          <label>起点（秒）<input className="input-field w-24" type="number" step="any" min={0}
            max={source.duration} value={start} onChange={e => setStart(e.target.value)} /></label>
          <label>终点（不含）<input className="input-field w-24" type="number" step="any" min={0}
            max={source.duration} value={end} onChange={e => setEnd(e.target.value)} /></label>
          <button type="button" className="btn-secondary" disabled={!validRange} onClick={analyze}>分析选段</button>
        </div>
        {!validRange && <p>请在片内选择正时长且不超过 60 秒的区间。</p>}
        {coverage && <div className="space-y-1" data-testid="study-coverage">
          <p>同一原片已存 {coverage.same.length} 段，合并重叠后覆盖 {coverage.covered.toFixed(3)} 秒。只按已存笔记计数，未确认也计入覆盖。</p>
          {coverage.overlap.length > 1 && <p>有 {coverage.overlap.length} 个笔记窗口与本段重叠。观察、切点和确认仍分开保留。</p>}
          {following && opened && <button type="button" className="btn-secondary" disabled={dirty}
            onClick={() => { setStart(String(following.start)); setEnd(String(following.end));
              setMessage("已填入未覆盖范围。请核对许可和区间，再点分析选段。"); }}>
            填入未覆盖段 {following.start.toFixed(3)}–{following.end.toFixed(3)} 秒
          </button>}
        </div>}
        {session && (Number(start) !== session.scan.start || Number(end) !== session.scan.end) &&
          <p role="alert">选区尚未重新分析。下方仍在编辑上次读取的区间。</p>}
      </section>}
      {session && edit && <>
        <p>自动分析只提供本机线索。先核对声画时点与分场，再写下观察和推论。原片、波形和逐帧分析值不会进入技法。</p>
        <StudyTimeline key={session.id} scan={session.scan} edit={edit} change={change} />
        <h5 className="border-t pt-2 font-semibold">提炼为原创拍摄方法</h5>
        <p>只写可迁移的方法和适用边界。不要复制台词、人物、原作情节或文件地址。可先留空保存观察。</p>
        {([["technique", "技法"], ["condition", "适用条件"], ["counterexample", "反例或不适用的情境"]] as const)
          .map(([field, label]) => <label className="block" key={field}>{label}
            <input className="input-field w-full" value={edit[field]} maxLength={240}
              onChange={e => change({ ...edit, [field]: e.target.value })} /></label>)}
        <label className="block"><input type="checkbox" disabled={!approved}
          checked={edit.confirmed} onChange={e => change(edit, e.target.checked)} />
          我已核对剪点、观察和推断，只确认上述抽象技法</label>
        {!approved && <p>确认前请至少填写一条镜头观察和三项方法说明，避免引号、斜杠、网址及文件名。</p>}
        <div className="flex flex-wrap items-center gap-1">
          <button type="button" className="btn-secondary" disabled={!session.undo.length} onClick={() => {
            const prev = session.undo.at(-1);
            if (prev) setSession({ ...session, edit: prev, undo: session.undo.slice(0, -1) });
          }}>撤销上一步</button>
          <button type="button" className="btn-secondary" disabled={!dirty}
            onClick={() => setSession({ ...session, edit: session.base, undo: [] })}>还原本次修改</button>
          <button type="button" className="btn-primary" disabled={!validStudyEdit(session.scan, edit)}
            onClick={save}>{edit.confirmed ? "保存并确认技法" : "保存本机笔记"}</button>
          <span>{dirty ? "离开前请保存" : opened ? "已保存" : "新笔记"}</span>
        </div>
      </>}
      <h5 className="border-t pt-2 font-semibold">此作品的本机笔记 {loaded && "· " + notes.length + " / 20"}</h5>
      <p>重新选片需再次确认权限。只有技法、条件、反例、短摘要和时间码可带入草稿。撤回确认不会移除已带出的内容。</p>
      {notes.length > 0 && <label className="block">在本作品已确认的抽象方法中查找
        <input type="search" className="input-field w-full" value={filter} maxLength={120} placeholder="搜索技法、适用条件或反例"
          onChange={e => setFilter(e.target.value)}/>
      </label>}
      {term && !filtered.length && <p>没有匹配的已确认方法。清空搜索可查看全部本机笔记。</p>}
      {filtered.map(note => <details key={note.id} className="space-y-1 rounded border border-white/15 p-2">
        <summary className="cursor-pointer break-words">{note.evidence.sha256.slice(0, 12)} · {note.evidence.start.toFixed(3)}–
          {note.evidence.end.toFixed(3)} 秒 · {note.edit.shots.length} 镜 · {note.edit.confirmed ? "作者已确认" : "待复核"}
          {note.edit.technique ? " · " + note.edit.technique : ""}</summary>
        <p>保存于 {new Date(note.savedAt).toLocaleString()} · 原始切点候选 {note.evidence.candidates.length} 处</p>
        <ol className="max-h-44 space-y-1 overflow-auto">
          {note.edit.shots.map((shot, i) => {
            const slot = studyInterval(note.evidence, note.edit.shots, i);
            return <li className="break-words" key={shot.frame}>{shot.scene ? "新场 · " : ""}镜 {i + 1} ·
              {slot.start.toFixed(3)}–{slot.end.toFixed(3)} 秒 · 观察 {shot.observation || "未填"} · 推断 {shot.hypothesis || "未填"}
              {shot.narrative && " · 叙事 " + shot.narrative}</li>;
          })}
          {note.edit.marks.map((mark, i) => <li key={"m" + i} className="break-words">
            {mark.kind === "action" ? "动作" : "声音"} · {mark.from.toFixed(3)}–{mark.to.toFixed(3)} 秒 · {mark.note}</li>)}
        </ol>
        <p className="break-words">适用条件 {note.edit.condition || "未填"} · 反例 {note.edit.counterexample || "未填"}</p>
        {note.edit.confirmed && <p>{studyDraft(note.evidence, note.edit)?.evidence}</p>}
        <div className="flex flex-wrap gap-1">
          <button type="button" className="btn-secondary" disabled={!rights} onClick={() => pick(note)}>重选同一原片并校对</button>
          {note.edit.confirmed && <>
            <button type="button" className="btn-secondary" disabled={dirty}
              onClick={() => manage(note, "draft")}>带入技法草稿</button>
            <button type="button" className="btn-secondary" disabled={dirty && note.id === opened?.id}
              onClick={() => manage(note, "withdraw")}>撤回确认</button>
          </>}
          <button type="button" className="btn-secondary" disabled={dirty && note.id === opened?.id}
            onClick={() => manage(note, "remove")}>删除笔记</button>
        </div>
      </details>)}
    </fieldset>
  </details>;
}
