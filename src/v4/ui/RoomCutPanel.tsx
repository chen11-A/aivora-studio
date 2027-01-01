import { useMemo, useRef, useState } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import { currentDirectorProposal } from "../film";
import { roomDirection } from "../stage/room-direction";
import {
  roomCutInventory, roomCutWindows, type RoomCutCommand, type RoomInventory, type RoomRow,
} from "../film/room-cut";
import { compileTimeline, ticksToSeconds } from "../timeline";

interface Props {
  snapshot: Snapshot;
  busy: boolean;
  edit(command: RevisionEdit, description: string): void;
}
const sec = (tick: number) => ticksToSeconds(tick).toFixed(3);
const title = (row: RoomRow, index: number) => `${index + 1} · ${row.shot.title}`;

function rehearsal(snapshot: Snapshot, row: RoomRow) {
  if (!snapshot.stage?.worlds?.length) return "";
  try {
    return roomDirection(snapshot, row.shot);
  } catch {
    return "原调度或机位依据已变化，请对照当前分镜重新排练。";
  }
}

export function RoomCutPanel(props: Props) {
  const [opened, setOpened] = useState(false);
  const { snapshot } = props;
  const inventory = useMemo(() => opened ? roomCutInventory(snapshot) : undefined, [opened, snapshot]);
  if (!currentDirectorProposal(snapshot.film)) return null;
  return <details className="panel" onToggle={e => setOpened(e.currentTarget.open)}>
    <summary>按导演计划自动试剪 · 先看回片再采用</summary>
    {inventory ? <RoomCutSession key={JSON.stringify([snapshot.project.id, snapshot.revision, inventory.proposalId])}
      {...props} plan={inventory}/> : opened && <p>本集没有已采用计划里的镜头。</p>}
  </details>;
}

function RoomCutSession({ snapshot, busy, edit, plan }: Props & { plan: RoomInventory }) {
  const { rows, spans, frameTick } = plan;
  const best = spans.slice().sort((a,b) => (b.last - b.first) - (a.last - a.first))[0];
  const [first, setFirst] = useState(best?.first ?? 0);
  const [last, setLast] = useState(best?.last ?? -1);
  const [draft, setDraft] = useState<Record<number, { id: string; offset?: string }>>({});
  const [rendering, setRendering] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<{ url: string; key: string; notes?: string[] }>();
  const player = useRef<HTMLVideoElement>(null);
  const locked = busy || rendering;
  const max = spans.find(r => r.first <= first && first <= r.last)?.last ?? -1;
  const range = rows.slice(first, last + 1);
  const selections = range.map((row, i) => {
    const choice = draft[first + i];
    const option = row.options.find(x => x.take.id === choice?.id) ?? row.options[0]!;
    return { row, option, offset: choice?.offset };
  });
  const command: RoomCutCommand = {
    type: "applyRoomCut", projectId: snapshot.project.id, episodeId: plan.episodeId, proposalId: plan.proposalId,
    choices: selections.map(({ row, option, offset }) => ({
      shotId: row.shot.id, takeId: option.take.id, sha256: option.sha256,
      ...(offset !== undefined ? { offsetFrames: offset === "" ? NaN : Number(offset) } : {}),
    })),
  };
  const key = JSON.stringify(command);
  const movie = preview?.key === key ? preview : undefined;
  const clear = () => { setError(""); setPreview(undefined); };
  const directions = useMemo(() => rows.map(row => rehearsal(snapshot,row)), [snapshot, rows]);
  const starts = rows.flatMap((_row, i) => spans.some(span => i >= span.first && i <= span.last) &&
    (plan.last === undefined || i === plan.last + 1) ? [i] : []);
  let issue = "";
  let total = 0;
  const cuts: { inPoint: number; outPoint: number; start: number; end: number }[] = [];
  try {
    total = compileTimeline(snapshot.timeline).totalTicks;
    for (const source of roomCutWindows(snapshot, command)) {
      const start = total;
      total += source.sourceOutTick - source.sourceInTick;
      cuts.push({ inPoint: source.sourceInTick, outPoint: source.sourceOutTick, start, end: total });
    }
  } catch (e) {
    issue = e instanceof Error ? e.message : String(e);
  }

  async function render() {
    clear();
    setRendering(true);
    try {
      const result = await window.aivoraV4.request({
        kind: "preview", projectId: snapshot.project.id, revision: snapshot.revision, roomCut: command,
      });
      if (result.kind !== "preview" || result.projectId !== snapshot.project.id || result.revision !== snapshot.revision)
        throw Error("预览依据已变化，请重新试剪。");
      if (result.durationTick !== total) throw Error("预览时长不符，请重新核对。");
      setPreview({ url: result.url, key, notes: result.subtitleNotes });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRendering(false);
    }
  }

  return <div className="stack-8">
    <p className="hint">按已采用导演计划匹配本集候选。先选能覆盖计划、时长最接近的版本。默认保留登记全段，原速硬切。仅按时长排序，表演、动作和对白仍需看片核对。</p>
    <p>本集 {rows.length} 镜，{rows.filter(r => r.options.length).length} 镜有备选。
      {plan.last === undefined ? "优先试剪最长连续片段。" : "只从当前剪辑末尾接下一镜，已有画面与声音保留。"}
      {spans.length ? "缺镜不跳接。" : ""}</p>
    {rows.map((r,i) => !r.status && !r.excluded.length ? null : <div key={r.shot.id}>
      {r.status && <small>{title(r, i)} · {r.status}</small>}
      {!!r.excluded.length && <details><summary>第 {i+1} 镜排除 {r.excluded.length} 个版本</summary>
        {r.excluded.map((reason,n) => <small key={n}>{reason}<br/></small>)}</details>}
    </div>)}
    {!spans.length ? <p>{plan.blocked || "当前没有能顺接的回片。可先补缺镜或使用单镜编辑。"}</p> : <>
      <div className="row wrap">
        <label>从 <select aria-label="试剪首镜" value={first} disabled={locked}
          onChange={e => {
            const start = Number(e.target.value);
            clear(); setFirst(start); setLast(spans.find(s => s.first <= start && start <= s.last)!.last);
          }}>{starts.map(i => <option key={i} value={i}>{title(rows[i]!,i)}</option>)}</select></label>
        <label>到 <select aria-label="试剪末镜" value={last} disabled={locked}
          onChange={e => { clear(); setLast(Number(e.target.value)); }}>
          {rows.slice(first,max+1).map((row,i) => <option key={row.shot.id} value={first+i}>{title(row,first+i)}</option>)}
        </select></label>
      </div>
      <p className="hint">所有源窗按项目帧格、出点不含。
        {["mixed","tracks"].includes(snapshot.timeline.audioMode ?? "native")
          ? "保留独立音轨，新增画面的素材原声静音。"
          : "新增画面随片带入原声，缺声不自动配音。"}
        {first > 0 && plan.last === undefined && "单独从所选首镜开始，前情未入本次试剪。"}
        {last < rows.length - 1 && "本段之后仍有镜头未接入。"}
      </p>
      {selections.map(({ row, option, offset }, i) => {
        const n = first + i;
        const cut = cuts[i];
        const difference = option.frames - row.frames;
        const beats = snapshot.film.outline?.beats.filter(b => row.shot.beatIds.includes(b.id)) ?? [];
        function update(id: string, value?: string) {
          clear(); setDraft({ ...draft, [n]: { id, offset: value } });
        }
        return <article className="stack-8" key={row.shot.id} style={{padding:"10px 0",borderTop:"1px solid #8885"}}>
          <strong>{title(row,n)} · 计划 {sec(row.shot.durationTick)} 秒</strong>
          {row.shot.cameraIntent && <small>{row.shot.continuityMode === "camera-switch" ?
            "换机位，核对同一物件与持物关系" : row.shot.continuityMode === "same-camera" ?
            "同机位，核对动作有没有重复" : "建立空间"} · {row.shot.cameraIntent}</small>}
          {beats.map(b => <small key={b.id}>{b.mustShowAction || b.text}
            {b.mustShowAction && b.kind === "dialogue" && " · " + b.text}
            {b.reveal?.show && " · 需看清 " + b.reveal.show}
            {b.reveal?.withhold && " · 暂不揭示 " + b.reveal.withhold}</small>)}
          {directions[n] && <details>
            <summary>3D 排练构图对照 · 实际回片待核</summary>
            <p className="hint">{directions[n]}</p>
            {cut && (difference !== 0 || offset !== undefined) && <small>画面长度或取窗有变，请按实际首尾画面核对，不能直接沿用预演时点。</small>}
          </details>}
          <div className="row wrap">
            <select aria-label={`第${n+1}镜候选`} disabled={locked} value={option.take.id} style={{maxWidth:"100%"}}
              onChange={e => update(e.target.value)}>
              {row.options.map(o => <option key={o.take.id} value={o.take.id}>
                {o.name} · {o.frames} 帧 · {o.take.id.slice(-8)}
              </option>)}
            </select>
            {difference > 0 && <label><input type="checkbox" checked={offset !== undefined} disabled={locked}
              onChange={e => update(option.take.id,e.target.checked ? "0" : undefined)}/>只用计划长度</label>}
            {offset !== undefined && <label>跳过开头帧数 <input aria-label={`第${n+1}镜跳过帧数`} type="number"
              style={{width:90}} min={0} max={difference} step={1} value={offset} disabled={locked}
              onChange={e => update(option.take.id,e.target.value)}/></label>}
          </div>
          {cut && <small>原片 {sec(cut.inPoint)}–{sec(cut.outPoint)} 秒 → 剪辑 {sec(cut.start)}–{sec(cut.end)} 秒
            {offset !== undefined && ` · 舍前 ${offset} 帧、后 ${difference - Number(offset)} 帧，请复核动作与台词`}
            {offset === undefined && difference > 0 && ` · 比计划长 ${difference} 帧，保留全段`}
            {difference < 0 && ` · 比计划短 ${-difference} 帧，可能缺动作，不补帧`}</small>}
        </article>;
      })}
      {issue ? <p role="alert">{issue}</p> : <div className="row wrap">
        <button type="button" disabled={locked} onClick={() => void render()}>预览自动试剪 · {sec(total)} 秒</button>
        {rendering && <button type="button" onClick={() => void window.aivoraV4.request({kind:"cancelRender"})}>取消渲染</button>}
      </div>}
      {error && <p role="alert">{error}</p>}
      {movie && !issue && <>
        <video key={movie.url} ref={player} src={movie.url} controls preload="metadata" aria-label="自动试剪预览"
          onError={() => {setPreview(undefined);setError("试剪预览无法播放，请重新渲染。");}}
          style={{width:"100%",maxHeight:"48vh",background:"#111"}}/>
        {movie.notes?.map((note,i) => <small key={i}>{note}</small>)}
        <div className="row wrap">{cuts.map((cut,i) => <button type="button" key={i}
          onClick={() => { if (player.current) player.current.currentTime = Math.max(0, ticksToSeconds(cut.start)-0.6); }}>
          查看第 {first+i+1} 镜入点</button>)}</div>
        <p className="hint">预览未写入。请听清接缝，核对物品和持物手、人物位置与信息揭示。确认后可在剪辑页继续调整，一次撤销退回试剪前。</p>
        <button type="button" disabled={locked} onClick={() => edit(command,"采用已预览的连续试剪")}>
          确认采用这 {range.length} 镜并剪入时间线
        </button>
      </>}
    </>}
  </div>;
}
