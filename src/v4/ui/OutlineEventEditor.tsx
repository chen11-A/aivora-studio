import type { FilmBeat, FilmOutline, Grip } from "../film/types";
import { useState } from "react";
import { labelFor } from "../film/dialogue";

export function OutlineEventEditor({ outline, index, update, inherited }: {
  outline: FilmOutline; index: number; update(value: Partial<FilmBeat>): void; inherited: string[];
}) {
  const beat = outline.beats[index]!;
  const [opened, setOpened] = useState(false);
  const h = beat.handoff;
  const k = beat.knowledge;
  const actors = outline.entities.filter(e => e.kind === "character");
  const here = actors.filter(e => beat.characterIds?.includes(e.id) || beat.speakerId === e.id);
  const props = outline.entities.filter(e => beat.props?.includes(e.id));
  const grip = (side: "before" | "after", value: Grip | null) => h && (
    <label className="field">{side === "before" ? "入镜持有" : "出镜持有"}
      <select value={value?.holderId ?? ""} onChange={e => update({ handoff: {
        ...h, [side]: e.target.value ? { holderId: e.target.value, hand: value?.hand ?? "right" } : null,
      } })}>
        <option value="">无人持有</option>
        {here.map(a => <option value={a.id} key={a.id}>{labelFor(a)}</option>)}
      </select>
      {value && <select aria-label={side === "before" ? "入镜手别" : "出镜手别"} value={value.hand}
        onChange={e => update({ handoff: { ...h, [side]: { ...value, hand: e.target.value as Grip["hand"] } } })}>
        <option value="left">本人左手</option><option value="right">本人右手</option><option value="both">双手</option>
      </select>}
    </label>
  );
  function changeState(key: "stateBefore" | "stateAfter", id: string, value: string) {
    const state = { ...beat[key], [id]: value };
    if (!value) delete state[id];
    update({ [key]: state });
  }
  return <details onToggle={e=>setOpened(e.currentTarget.open)}>
    <summary>出入态与知情 · {beat.id.slice(-6)}</summary>
    <p className="hint">只有确认故事节拍后才采用。回忆只读指定拍的出态，本拍变化不传回主线。</p>
    <label className="field">剧情时点
      <select value={beat.recallAfter ?? ""} onChange={e => update({ recallAfter: e.target.value || undefined })}>
        <option value="">顺叙，承接此前已确认状态</option>
        {opened && outline.beats.slice(0, index).map((b, i) => <option value={b.id} key={b.id}>回忆 · 第 {i + 1} 拍后 · {b.text.slice(0, 20)}</option>)}
      </select>
    </label>
    <p className="hint">入态依据（草稿） · {inherited.join(" / ") || "未记录"}</p>
    {outline.entities.filter(e => here.includes(e) || props.includes(e) || Object.hasOwn(beat.stateBefore ?? {}, e.id)
      || Object.hasOwn(beat.stateAfter ?? {}, e.id)).map(e =>
      <div key={e.id} className="row wrap">
        <span>{labelFor(e)}</span>
        <input placeholder="入态，如书页刚露角" value={beat.stateBefore?.[e.id] ?? ""}
          onChange={ev => changeState("stateBefore", e.id, ev.target.value)} />
        <input placeholder="出态，如手指刚触纸" value={beat.stateAfter?.[e.id] ?? ""}
          onChange={ev => changeState("stateAfter", e.id, ev.target.value)} />
      </div>)}
    <div className="row wrap">
      <label className="field">交接道具
        <select value={h?.propId ?? ""} onChange={e => update({ handoff: e.target.value ?
          { before: null, after: null, propId: e.target.value, event: "hold" } : undefined })}>
          <option value="">{props.length ? "不登记" : "先勾选本拍道具与角色"}</option>
          {props.map(p => <option value={p.id} key={p.id}>{labelFor(p)}</option>)}
        </select>
      </label>
      {h && <>
        {grip("before", h.before)}
        {grip("after", h.after)}
        <select aria-label="交接事件" value={h.event} onChange={e => update({ handoff: { ...h, event: e.target.value as typeof h.event } })}>
          <option value="hold">保持</option><option value="take">拿起</option><option value="leave">放下</option>
          <option value="change-hand">同人换手</option><option value="transfer">移交他人</option>
        </select>
      </>}
    </div>
    <div className="row wrap">
      <select aria-label="知情角色" value={k?.characterId ?? ""} onChange={e => update({ knowledge: e.target.value ?
        { characterId: e.target.value, channel: "saw", fact: "" } : undefined })}>
        <option value="">不登记新增认知</option>
        {actors.map(a => <option value={a.id} key={a.id}>{labelFor(a)}</option>)}
      </select>
      {k && <>
        <select aria-label="知情来源" value={k.channel} onChange={e => update({ knowledge: { ...k, channel: e.target.value as typeof k.channel } })}>
          <option value="saw">目击</option><option value="heard">听说</option><option value="believes">主观判断或误信</option>
          <option value="retract">撤回此前同一认知</option>
        </select>
        <input placeholder="只看见纸角，尚未见落款" value={k.fact} onChange={e => update({ knowledge: { ...k, fact: e.target.value } })} />
      </>}
    </div>
    <div className="row wrap">
      <input placeholder="本拍须让观众看到" value={beat.reveal?.show ?? ""}
        onChange={e => update({ reveal: { ...beat.reveal, show: e.target.value || undefined } })} />
      <input placeholder="本拍不得提前揭示" value={beat.reveal?.withhold ?? ""}
        onChange={e => update({ reveal: { ...beat.reveal, withhold: e.target.value || undefined } })} />
    </div>
  </details>;
}
