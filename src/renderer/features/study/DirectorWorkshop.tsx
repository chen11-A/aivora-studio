import { useEffect, useMemo, useState } from "react";
import { reviewContext } from "@shared/candidate-review-context";
import { repeatsEvidence } from "@shared/technique-fit";
import { publishedUses } from "@shared/delivery-learning";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { projectReview } from "../../lib/candidate-review";
import { getDesktopClient } from "../../lib/desktop-client";
import type { StudyNote } from "@shared/reference-study";
import { studioSessionToken, useStudioStore } from "../../store/useStudioStore";
import { ReferenceStudyPanel } from "./ReferenceStudyPanel";
import { TechniqueTransfer } from "./TechniqueTransfer";
import { performanceUse } from "@shared/performance-use";
import { performanceLessonIssue } from "./performance-lesson";
import { canLearn, observationContext } from "./experience";
import { ExperienceFields, ExperienceEvidence } from "./ExperienceFields";
import { HoldoutPanel, holdoutIssue, recordHoldout } from "./HoldoutPanel";
import { draftFor, lineageIssue, Notebook, reusable, nextBook, purposes, techniques, type Book, type Card, type Draft, type Holdout, type Purpose } from "./techniques";

type Props = { workspace: ProjectWorkspace; activeShotId: string | null; activeEpisodeId: string | null };
const field = "aivora-input w-full";
const small = "btn-secondary text-xs";
function getBook(key: string) {
  const raw = localStorage.getItem(key);
  return {raw, book: Notebook.parse(raw === null ? {cards: [], changes: []} : JSON.parse(raw))};
}

export function DirectorWorkshop(props: Props) {
  const {dirPath, project} = props.workspace;
  const session = useStudioStore(studioSessionToken);
  const scope = JSON.stringify([dirPath, project.id, project.createdAt, session, props.activeEpisodeId, props.activeShotId]);
  const [loaded, setLoaded] = useState<{scope: string; key?: string; notes?: StudyNote[]}>();
  useEffect(() => {
    let active = true;
    void getDesktopClient().referenceStudy({projectId: project.id, action: "list"}).then(reply => {
      if (active) setLoaded(reply.state === "notes" && reply.scope
        ? {scope, key: "aivora.director-notes.v1." + reply.scope, notes: reply.notes} : {scope});
    }).catch(() => { if (active) setLoaded({scope}); });
    return () => { active = false; };
  }, [dirPath, project.id, project.createdAt, scope]);
  if (loaded?.scope !== scope) return <p>正在定位本机作品…</p>;
  if (!loaded.key) return <p role="alert">无法确认本机作品，已停用技法库。</p>;
  return <Workshop key={JSON.stringify([scope, props.activeEpisodeId, props.activeShotId])} {...props} storage={loaded.key} initialNotes={loaded.notes ?? []} session={session} />;
}

function Evidence({ws, shot, collect}: { ws: ProjectWorkspace; shot: Shot; collect: (evidence: string, role: Draft["role"], observation: string, candidate: NonNullable<Draft["candidate"]>) => void }) {
  const receipt = publishedUses(ws).get(shot.id);
  const useRows = useMemo(() => performanceUse(ws), [ws]);
  const used = receipt?.episodeId === shot.episodeId ? receipt.item : undefined;
  const [seen, setSeen] = useState("");
  const [reveal, setReveal] = useState(false);
  const takes = ws.takes.filter(t => t.shotId === shot.id && t.kind === "video");
  const [observed, setObserved] = useState("");
  return <details>
    <summary>先写看到的动作，再对照审片和正式用片</summary>
    <label>先选刚看过的版本<select className={field} value={observed} onChange={e => {
      setObserved(e.target.value); setSeen(""); setReveal(false);
    }}><option value="">选择版本</option>{takes.map(t => <option key={t.id} disabled={!t.mediaSha256}
      value={t.id + "/" + t.mediaSha256}>V{t.versionNumber} · {t.mediaSha256?.slice(0, 10) ?? "摘要待核"}</option>)}</select></label>
    <label>先原速看候选，记录时间、发生的事和不确定处
      <textarea className={field} maxLength={360} value={seen} disabled={reveal || !observed} onChange={e => setSeen(e.target.value)} /></label>
    <button type="button" className={small} disabled={!seen.trim()} onClick={() => setReveal(!reveal)}>
      {reveal ? "重写观察" : "对照作者意见与用片"}</button>
    {reveal && <>
      <p>本镜原意 · {shot.visualPrompt || "待填"}</p>
      <p>{used ? "最近正式导出 " + receipt?.record + " · 本集 " + used.start + "–" + used.end +
        " 秒，素材 " + used.from + "–" + used.to + " 秒，速度 " + used.rate + "，定格 " + used.freeze +
        " 秒。声源为合成前选用轨道，跨镜和实际听感须核成片。画面 " + used.takeId + "，" + (used.audio ? (used.audio.preserved ? "保留原声 " : "片内原声 ") +
        (used.audio.native?.id ?? used.audio.native?.hash?.slice(0,12) ?? "无") + "，配音 " + (used.audio.speech?.id ?? "无") : "声音来源待核")
        : "没有可核对的正式用片记录。当前选择不算正式采用。"}</p>
      {takes.filter(t => t.id + "/" + t.mediaSha256 === observed).map(take => {
        const target = {projectId: ws.project.id, shot, take};
        const record = projectReview(target);
        const verdict = record?.verdict;
        const ctx = reviewContext(target);
        const matched = verdict?.stamp === ctx.stamp && verdict.marks.length === ctx.beats.length;
        const declined = take.rejected || record?.blocked || verdict?.marks.includes("fail");
        const passed = !declined && matched && verdict?.marks.every(m => m === "pass");
        const usedHere = used && used.takeId === take.id && take.mediaSha256 && used.hash === take.mediaSha256;
        return <div key={take.id} className="border rounded p-2 space-y-1">
          <p>V{take.versionNumber} · {take.id === shot.selectedVideoTakeId ? "当前选中" : "候选"}
            {usedHere ? " · 正式入片" : ""} · {declined ? "未通过" : passed ? "逐拍通过" : "未核实"}</p>
          {verdict?.viewing && <p>作者取舍 · {verdict.viewing.reason}，不自动推广为长期偏好</p>}
          {useRows.find(r => r.take === take.id)?.attempts.map(({a,status},i) =>
            <div key={a.id} className="space-y-1 border-t">
              <p>第 {i+1} 次 · {a.action} · {a.outcome} · {status}。{a.note}</p>
              {(["动作","停顿"] as const).map(property => {
                const from = property === "动作" ? a.start : a.pauseFrom;
                const to = property === "动作" ? a.end : a.start;
                if (from == null) return null;
                return <button key={property} type="button" className={small}
                  onClick={() => collect(["本镜 V"+take.versionNumber,"第"+(i+1)+"次",property,
                    from+"–"+to+" 秒",status,"审片 "+record?.revision].join(" · "), "尚待验证",seen,
                    {id:take.id,hash:take.mediaSha256!,revision:record!.revision,failed:Boolean(!passed),
                    excerpt:{attempt:a.id,property,from,to,releaseId:receipt?.record}})}>
                  只复盘{property} {from}–{to} 秒</button>;
              })}
            </div>)}
          <p>技术筛查 · {verdict?.screening?.slice(0, 180) || "无记录"}</p>
          <p>作者意见{verdict && !matched ? "（旧稿）" : ""} · {verdict?.note || "未填"}</p>
          <button type="button" className={small} onClick={() => collect(
            [shot.id, take.id, take.mediaSha256?.slice(0, 12) ?? "摘要待核",
              record ? "审片记录 " + record.revision : "未审", usedHere ? receipt?.record + " 素材 " + used.from + "–" + used.to + " 秒" : "未核用片"].join(" · "),
            declined ? "反例" : "尚待验证", seen, {
                id: take.id, hash: take.mediaSha256!, revision: record?.revision ?? 0, failed: Boolean(declined || !passed),
              })}>以这版和本次观察起草</button>
        </div>;
      })}
      {!takes.length && <p>本镜暂无视频候选。</p>}
    </>}
    {reveal && <p>观察草稿 · {seen}。只在下方技法卡确认后保留摘要，赶工和替代方案请记作临时妥协。</p>}
  </details>;
}

function Workshop({workspace: ws, activeEpisodeId, activeShotId, storage, session, initialNotes}: Props & {storage: string; session: number; initialNotes: StudyNote[]}) {
  const shot = ws.shots.find(s => s.id === activeShotId && s.episodeId === activeEpisodeId);
  const [state, setState] = useState(() => { try { return getBook(storage); } catch { return null; } });
  const [error, setError] = useState("");
  const currentContributions = useMemo(() => performanceUse(ws), [ws]);
  const [draft, setDraft] = useState<Draft>(() => draftFor(purposes.find(p => techniques[p].hint.test(shot?.visualPrompt ?? "")) ?? "prop"));
  const lesson = draft.lesson ?? (shot ? observationContext(ws, shot) : undefined);
  const [checked, setChecked] = useState(false);
  const [notes, setNotes] = useState(initialNotes);
  const [remove, setRemove] = useState("");
  // A background window can revoke a card while the local proposal is still open.
  const [, refreshTime] = useState(0);
  useEffect(() => {
    function reread(e: StorageEvent) {
      if (e.key && e.key !== storage) return;
      try { setState(getBook(storage)); } catch { setState(null); }
      setChecked(false); setRemove("");
    }
    window.addEventListener("storage", reread);
    return () => window.removeEventListener("storage", reread);
  }, [storage]);
  useEffect(() => {
    const now = Date.now();
    const expires = state?.book.cards.flatMap(c => c.lesson?.expires ? [Date.parse(c.lesson.expires)] : [])
      .filter(t => t > now) ?? [];
    if (!expires.length) return;
    const timer = window.setTimeout(() => refreshTime(n => n + 1), Math.min(Math.min(...expires) - now, 2_000_000_000));
    return () => window.clearTimeout(timer);
  });
  const update = (change: Partial<Draft>) => { setDraft(d => ({...d, ...change})); setChecked(false); };
  const reset = (purpose: Purpose) => { setDraft(draftFor(purpose)); setChecked(false); };
  function current() {
    try { return session === studioSessionToken() && state?.raw === localStorage.getItem(storage); }
    catch { return false; }
  }
  function linked(card: Draft, evidence = notes, project = ws) {
    if (!state || lineageIssue(state.book, card)) return false;
    if (card.source === "本机拉片") return evidence.some(n => n.edit.confirmed &&
      n.id === card.note?.id && n.revision === card.note?.revision);
    if (card.source !== "本剧复盘") return true;
    const c = card.candidate;
    if (!c) return false;
    const take = project.takes.find(t => t.id === c.id && t.mediaSha256 === c.hash);
    const origin = project.shots.find(s => s.id === take?.shotId);
    if (!take || !origin || performanceLessonIssue(project, take, card,
      project === ws ? currentContributions : undefined)) return false;
    const target = {projectId: project.project.id, take, shot: origin};
    const review = projectReview(target);
    return c.revision === (review?.revision ?? 0) && (card.role !== "正例" ||
      (!c.failed && !take.rejected && !review?.blocked && review?.verdict?.stamp === reviewContext(target).stamp &&
       review.verdict.marks.length === reviewContext(target).beats.length && review.verdict.marks.every(m => m === "pass")));
  }
  async function confirmSource(card: Card, instruction?: string) {
    const reply = await getDesktopClient().referenceStudy({projectId: ws.project.id, action: "list"});
    const w = useStudioStore.getState().workspace;
    if (!w || w.project.id !== ws.project.id || w.dirPath !== ws.dirPath || !current() || reply.state !== "notes" ||
        useStudioStore.getState().activeShotId !== activeShotId || useStudioStore.getState().activeEpisodeId !== activeEpisodeId ||
        "aivora.director-notes.v1." + reply.scope !== storage) return false;
    if (card.note && !linked(card, reply.notes, w)) { setNotes(reply.notes); return false; }
    if (card.note && instruction) {
      const reference = reply.notes.find(n => n.id === card.note?.id && n.revision === card.note?.revision)?.edit;
      if (!reference) return false;
      const privateNotes = [reference.technique, reference.condition, reference.counterexample,
        ...reference.shots.flatMap(s => [s.observation, s.hypothesis, s.narrative ?? ""]), ...reference.marks.map(m => m.note)];
      if (repeatsEvidence(card, instruction, privateNotes))
        throw new Error("请改写本镜指令，不得直接复制参考片笔记。");
    }
    return linked(card, reply.notes, w);
  }
  async function save(card: Card, action: Parameters<typeof nextBook>[2], holdout?: Holdout) {
    if (!state || !current()) { setError("其他窗口或作品状态已变化，请重新打开。"); return; }
    if ((action === "启用" || action === "保存") && !canLearn(card.lesson, card.role)) {
      setError("临时占位和预算折中仅可留作导演方法下的临时妥协。缺任务或参考发送依据、输入有误时不能记为模型表现。"); return;
    }
    if (action === "启用" || action === "保存") {
      const source = card.candidate && ws.takes.find(t => t.id === card.candidate!.id);
      const issue = lineageIssue(state.book, card) ||
        (source && performanceLessonIssue(ws,source,card,currentContributions));
      if (issue || !linked(card) || !await confirmSource(card).catch(() => false)) {
        setError(issue ?? "来源已变、尚未确认或未通过审片。请刷新本机笔记并重新核对。"); return;
      }
    }
    if (!current()) { setError("其他窗口或作品状态已变化，请重新打开。"); return; }
    if (holdout) {
      const live = useStudioStore.getState();
      const target = live.workspace?.shots.find(s => s.id === holdout.shotId && s.episodeId === holdout.episodeId);
      if (!target || !live.workspace || live.activeShotId !== target.id || live.activeEpisodeId !== target.episodeId ||
          target.updatedAt !== holdout.shotVersion || target.sceneId !== holdout.sceneId ||
          holdoutIssue(state.book, card, target, live.workspace)) {
        setError("对照的场次或版本已经变化，请重新核对。"); return;
      }
    }
    try {
      const book = holdout ? recordHoldout(state.book, holdout) : nextBook(state.book, card, action);
      const raw = JSON.stringify(book);
      localStorage.setItem(storage, raw);
      setState({book, raw}); setError(""); setRemove(""); setChecked(false);
    } catch { setError("无法保存，请检查必填文字、250 条本机上限和可用空间。"); }
  }
  if (!state) return <p role="alert">本机技法记录不可读，保留原数据，停止写入。</p>;
  const book: Book = state.book;
  return <div className="space-y-3 text-xs break-words" data-testid="director-workshop">
    <h3 className="font-semibold">导演学习 · 只供本机本作品</h3>
    <p>拉片观察和创作证据留在本地，不随作品迁移。只有确认写入表演单的本镜原创指令才会参与后续制作。</p>
    <label>本镜叙事目的
      <select className={field} value={draft.purpose} onChange={e => reset(e.target.value as Purpose)}>
        {purposes.map(p => <option key={p} value={p}>{techniques[p].label}</option>)}
      </select></label>
    <ReferenceStudyPanel workspace={ws} onNotes={setNotes} onDraft={(input, note) => {
      setDraft({...draftFor(draft.purpose), ...input, note: {id: note.id, revision: note.revision}, source: "本机拉片"}); setChecked(false);
    }} />
    {shot && <Evidence key={shot.id + "/" + shot.selectedVideoTakeId} ws={ws} shot={shot}
      collect={(evidence, role, observation, candidate) => {
        setDraft({...draftFor(draft.purpose), source: "本剧复盘", evidence, role, observation, candidate,
          lesson: observationContext(ws, shot, ws.takes.find(t => t.shotId === shot.id && t.id === candidate.id && t.mediaSha256 === candidate.hash))}); setChecked(false);
      }}/>}
    <fieldset className="space-y-1 rounded border p-2">
      <legend>从观察提炼原创技法</legend>
      <select aria-label="来源" className={field} value={draft.source} onChange={e => {
        setDraft({...draftFor(draft.purpose), evidence: "", source: e.target.value as Draft["source"]}); setChecked(false);
      }}>
        {["原创练习","公开复盘","本机拉片","本剧复盘"].map(x => <option key={x} disabled={x === "本机拉片" || x === "本剧复盘"}>{x}</option>)}
      </select>
      {([["evidence","出处或本机证据定位"],["observation","主创原意或实际观察"],["technique","我的推论与原创手法"],
        ["condition","适用条件"],["counterexample","反例或禁用条件"]] as const).map(([key,label]) =>
        <label className="block" key={key}>{label}
          <textarea className={field} rows={2} value={draft[key]} readOnly={key === "evidence" && !!(draft.note || draft.candidate)} maxLength={360} onChange={e => update({[key]: e.target.value})}/>
        </label>)}
      {lesson && <ExperienceFields lesson={lesson} method={draft.purpose === "prop" ? [draft.condition, draft.technique].join("。") : undefined}
        update={patch => update({lesson: {...lesson, ...patch}})}/>}
      {draft.candidate && <p>主动看过两版，且最新正式剪辑完整使用了你选的动作或停顿，才可记录为本剧偏好。占位和预算妥协只作临时记录。</p>}
      <label>作者判定
        <select className={field} value={draft.role} onChange={e => update({role: e.target.value as Draft["role"]})}>
          {["正例","反例","临时妥协","尚待验证"].map(x => <option key={x}>{x}</option>)}
        </select>
      </label>
      <label><input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)}/>
        已核对依据和使用权，只保留抽象方法，不带原台词、脸、画面或声音</label>
      <button type="button" className="btn-primary" disabled={!checked} onClick={() => {
        save({...draft, lesson, id: crypto.randomUUID(), created: new Date().toISOString(), enabled: false}, "保存");
      }}>保存为停用版本</button>
    </fieldset>
    {error && <p role="alert">{error}</p>}
    <p>按用途、镜头范围、人物、道具及机位匹配一正一反。跨题判断依照文字，仍须核实原片。撤回或删除原版本后，其修订版也停止推荐，已经写入的表演单保留，需在本镜单独复核。</p>
    {book.cards.filter(c => c.purpose === draft.purpose).map(c => <details key={c.id}>
      <summary>{c.retiredAt ? "已撤回" : !linked(c) ? "来源失效" : c.enabled ? "已启用" : c.role} · {c.source} · {c.technique}</summary>
      <p>{c.created} · {c.id.slice(0, 8)} {c.parent && " · 来自 " + c.parent.slice(0,8)}</p>
      <ExperienceEvidence lesson={c.lesson} />
      {c.parent && book.cards.filter(p => p.id === c.parent).map(p =>
        <p key={p.id}>修订前 · {p.technique}（{p.condition}）。修订不会自行替换已写入的旧版。</p>)}
      {!linked(c) && <p>{lineageIssue(book, c) ?? "来源已变"}，停止提案。旧卡片仅作记录。</p>}
      <p>{c.evidence} · {c.observation}</p><p>适用 · {c.condition}{"\u3000"}避用 · {c.counterexample}</p>
      {shot && linked(c) && reusable(c) &&
        <HoldoutPanel key={shot.id + "/" + shot.updatedAt + "/" + c.id} book={book} card={c} shot={shot} ws={ws}
          record={row => void save(c, "保存", row)} />}
      {!c.retiredAt && <>
        {(c.enabled || reusable(c)) && <button type="button" className={small} disabled={!c.enabled && !linked(c)} onClick={() => save(c,c.enabled ? "停用" : "启用")}>{c.enabled ? "停用" : "启用提案"}</button>}
        <button type="button" className={small} disabled={!linked(c)} onClick={() => {
          setDraft({note: c.note, lesson: c.lesson, candidate: c.candidate, purpose: c.purpose, source: c.source, role: "尚待验证", parent: c.id, observation: c.observation,
            technique: c.technique, evidence: c.evidence, condition: c.condition, counterexample: c.counterexample});
          setChecked(false);
        }}>修订为新版本</button>
        <button type="button" className={small} onClick={() => {
          if (book.cards.some(b => b.parent === c.id) && !window.confirm("撤回本条及后续修订版的推荐？已写入表演单的内容保留。")) return;
          void save(c, "撤回");
        }}>撤回</button>
      </>}
      <button type="button" className={small} onClick={() => remove === c.id ? save(c,"删除") : setRemove(c.id)}>
        {remove === c.id ? "确认删除本地内容" : "删除"}</button>
    </details>)}
    {shot ? <TechniqueTransfer key={shot.id + "/" + draft.purpose} ws={ws} shot={shot}
      purpose={draft.purpose} book={{...book, cards: book.cards.filter(c => linked(c))}} current={current} confirmSource={confirmSource}/> : <p>选择当前分集的一个镜头后，可在这里对照方案。</p>}
    <details><summary>本机修改与撤回记录</summary>
      {book.changes.map((c,i) => <p key={i}>{c.at} · {c.id.slice(0,8)} · {c.event}</p>)}
    </details>
  </div>;
}
