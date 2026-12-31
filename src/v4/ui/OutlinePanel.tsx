import { CheckCircle2, Plus, Sparkles } from "lucide-react";
import { useState } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import type { FilmBeat, FilmEntity, FilmOutline } from "../film";
import { prepareProseOutline } from "../story/prose-analyzer";
import { prepareOutline } from "./outline-draft";

const entityLabels = { character: "角色", location: "场景", prop: "道具" };

export function OutlinePanel({
  snapshot,
  busy,
  edit,
}: {
  snapshot: Snapshot;
  busy: boolean;
  edit(command: RevisionEdit, description: string): void;
}) {
  const existing = snapshot.film.outline;
  const episodeFallback = snapshot.production.activeEpisodeId ?? snapshot.episodes[0]!.id;
  const [draft, setDraft] = useState<FilmOutline>(() =>
    existing?.scriptRevision === snapshot.film.scriptRevision
      ? structuredClone(existing)
      : prepareOutline(snapshot.project.scriptText, snapshot.film.scriptRevision, episodeFallback, () => crypto.randomUUID()),
  );
  const [ambiguousIds, setAmbiguousIds] = useState<string[]>([]);
  const [kind, setKind] = useState<FilmEntity["kind"]>("character");
  const [name, setName] = useState("");

  const updateBeat = (id: string, update: Partial<FilmBeat>) =>
    setDraft((old) => ({
      ...old,
      beats: old.beats.map((beat) => (beat.id === id ? { ...beat, ...update } : beat)),
    }));

  const addEntity = () => {
    if (!name.trim() || draft.entities.some((entity) => entity.name === name.trim() && entity.kind === kind)) return;
    setDraft((old) => ({
      ...old,
      entities: [...old.entities, { id: crypto.randomUUID(), kind, name: name.trim() }],
    }));
    setName("");
  };

  const runProseAnalysis = () => {
    const analyzed = prepareProseOutline(
      snapshot.project.scriptText,
      snapshot.film.scriptRevision,
      episodeFallback,
      () => crypto.randomUUID(),
    );
    setDraft(analyzed.outline);
    setAmbiguousIds(analyzed.ambiguousBeatIds);
  };

  const confirmed =
    existing?.scriptRevision === snapshot.film.scriptRevision &&
    JSON.stringify(existing.scenes) === JSON.stringify(draft.scenes) &&
    JSON.stringify(existing.entities) === JSON.stringify(draft.entities) &&
    JSON.stringify(existing.beats) === JSON.stringify(draft.beats);

  return (
    <section className="panel outline-panel">
      <div className="row between wrap">
        <h2>
          场次与故事节拍 <span>{draft.beats.length} 项</span>
        </h2>
        <div className="row wrap">
          <button disabled={busy} onClick={runProseAnalysis}>
            <Sparkles size={14} strokeWidth={1.75} aria-hidden="true" /> 智能拆解小说节拍
          </button>
          <button
            className="primary"
            disabled={
              busy ||
              confirmed ||
              !draft.beats.length ||
              draft.beats.some((beat) => !beat.text.trim() || (beat.kind === "dialogue" && !beat.speakerId))
            }
            onClick={() => edit({ type: "setFilmOutline", outline: { ...draft, id: crypto.randomUUID() } }, "确认故事节拍")}
          >
            <CheckCircle2 size={14} strokeWidth={1.75} aria-hidden="true" /> 确认故事节拍
          </button>
        </div>
      </div>

      <p className="hint">
        {confirmed
          ? "已确认本稿故事节拍。修改后可重新确认。"
          : "支持剧本行与长篇小说引号对白无损拆解（100% 覆盖原文字符区间）；确认说话人与场次后进入导演分镜。"}
      </p>
      {ambiguousIds.length > 0 && (
        <p className="hint">提示：检测到 {ambiguousIds.length} 处引号对白说话人继承自上下文，请核对下方说话人归属。</p>
      )}

      <div className="row wrap">
        <select aria-label="实体种类" value={kind} onChange={(e) => setKind(e.target.value as FilmEntity["kind"])}>
          {Object.entries(entityLabels).map(([key, label]) => (
            <option key={key} value={key}>{label}</option>
          ))}
        </select>
        <input aria-label="实体名称" placeholder="例如：书店、钥匙、阿宁" value={name} onChange={(e) => setName(e.target.value)} />
        <button disabled={busy || !name.trim()} onClick={addEntity}>
          <Plus size={14} strokeWidth={1.75} aria-hidden="true" /> 添加实体
        </button>
        {draft.entities.map((entity) => (
          <span className="badge" key={entity.id}>
            {entityLabels[entity.kind]} · {entity.name}
          </span>
        ))}
      </div>

      <div className="outline-scenes">
        {draft.scenes.map((scene, index) => (
          <div className="row wrap" key={scene.id}>
            <input
              aria-label={`场次 ${index + 1} 名称`}
              value={scene.title}
              onChange={(e) =>
                setDraft((old) => ({
                  ...old,
                  scenes: old.scenes.map((item) => (item.id === scene.id ? { ...item, title: e.target.value } : item)),
                }))
              }
            />
            {snapshot.episodes.length > 1 && (
              <select
                aria-label={`场次 ${index + 1} 分集`}
                disabled={snapshot.scenes.some((item) => item.id === scene.id)}
                value={scene.episodeId}
                onChange={(e) =>
                  setDraft((old) => ({
                    ...old,
                    scenes: old.scenes.map((item) => (item.id === scene.id ? { ...item, episodeId: e.target.value } : item)),
                  }))
                }
              >
                {snapshot.episodes.map((item) => (
                  <option key={item.id} value={item.id}>{item.title}</option>
                ))}
              </select>
            )}
            <select
              aria-label={`场次 ${index + 1} 场景实体`}
              value={scene.locationId ?? ""}
              onChange={(e) =>
                setDraft((old) => ({
                  ...old,
                  scenes: old.scenes.map((item) =>
                    item.id === scene.id ? { ...item, locationId: e.target.value || undefined } : item,
                  ),
                }))
              }
            >
              <option value="">未指定场景实体</option>
              {draft.entities
                .filter((item) => item.kind === "location")
                .map((item) => (
                  <option key={item.id} value={item.id}>{item.name}</option>
                ))}
            </select>
          </div>
        ))}
        <button
          disabled={busy}
          onClick={() =>
            setDraft((old) => ({
              ...old,
              scenes: [
                ...old.scenes,
                { id: crypto.randomUUID(), episodeId: episodeFallback, title: `场次 ${old.scenes.length + 1}` },
              ],
            }))
          }
        >
          添加节拍场次
        </button>
      </div>

      <div className="stack-8">
        {draft.beats.map((beat, index) => (
          <div className="beat-row" key={beat.id}>
            <div>
              <small className="tabular">节拍 {String(index + 1).padStart(2, "0")} · 原文 [{beat.sourceStart}, {beat.sourceEnd})</small>
              <p>{snapshot.project.scriptText.slice(beat.sourceStart, beat.sourceEnd)}</p>
            </div>
            <label className="field">
              场次
              <select aria-label={`节拍 ${index + 1} 场次`} value={beat.sceneId} onChange={(e) => updateBeat(beat.id, { sceneId: e.target.value })}>
                {draft.scenes.map((scene) => (
                  <option key={scene.id} value={scene.id}>{scene.title}</option>
                ))}
              </select>
            </label>
            <label className="field">
              事件
              <select
                aria-label={`节拍 ${index + 1} 事件`}
                value={beat.kind}
                onChange={(e) => updateBeat(beat.id, { kind: e.target.value as FilmBeat["kind"], speakerId: undefined })}
              >
                <option value="action">动作 / 叙事</option>
                <option value="dialogue">对白</option>
              </select>
            </label>
            <label className="field">
              {beat.kind === "dialogue" ? "对白" : "动作"}
              <input aria-label={`节拍 ${index + 1} 内容`} value={beat.text} onChange={(e) => updateBeat(beat.id, { text: e.target.value })} />
            </label>
            {beat.kind === "dialogue" && (
              <label className="field">
                说话人
                <select
                  aria-label={`节拍 ${index + 1} 说话人`}
                  value={beat.speakerId ?? ""}
                  onChange={(e) => updateBeat(beat.id, { speakerId: e.target.value || undefined })}
                >
                  <option value="">选择角色</option>
                  {draft.entities
                    .filter((item) => item.kind === "character")
                    .map((item) => (
                      <option key={item.id} value={item.id}>{item.name}</option>
                    ))}
                </select>
              </label>
            )}
            <div className="beat-tags row wrap">
              {draft.entities
                .filter((item) => item.kind !== "location")
                .map((entity) => {
                  const field = entity.kind === "character" ? "characterIds" : "props";
                  const chosen = beat[field] ?? [];
                  return (
                    <label key={entity.id}>
                      <input
                        type="checkbox"
                        checked={chosen.includes(entity.id)}
                        onChange={(e) =>
                          updateBeat(beat.id, {
                            [field]: e.target.checked ? [...chosen, entity.id] : chosen.filter((id) => id !== entity.id),
                          })
                        }
                      />
                      {entity.name}
                    </label>
                  );
                })}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
