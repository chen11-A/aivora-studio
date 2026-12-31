import type { FilmBeat, FilmEntity, FilmOutline } from "../film";
import type { ProjectScene } from "../core";
import { dialogueTurns } from "../film/dialogue";

type Id = () => string;
// Explicit line-oriented preparation, not AI inference. The original UTF-16
// ranges stay intact even for dialogue prefix removal and CRLF input.
export function prepareOutline(source: string, scriptRevision: string, episodeId: string, id: Id): FilmOutline {
  const entities: FilmEntity[] = [];
  const beats: FilmBeat[] = [];
  const scenes: ProjectScene[] = [];
  let scene: ProjectScene | undefined;
  const addScene = (title: string) => {
    scene = { id: id(), episodeId, title };
    scenes.push(scene);
    return scene;
  };
  for (const match of source.matchAll(/[^\r\n]+/g)) {
    const raw = match[0];
    const line = raw.trim();
    if (!line) continue;
    const heading = /^场次\s*[^：:]*[：:]\s*(.+)$/u.exec(line);
    if (heading) {
      addScene(heading[1]!.trim());
      // Keep the heading range represented in the outline, not dropped.
    }
    const current = scene ?? addScene("场次 1");
    const turns = heading ? [] : dialogueTurns(raw, match.index!);
    if (!turns.length) beats.push({ id: id(), sceneId: current.id, kind: "action", text: line,
      sourceStart: match.index!, sourceEnd: match.index! + raw.length });
    for (const { name, text, start, labelStart, end } of turns) {
      const direction = source.slice(start, labelStart).trim();
      if (direction) beats.push({id:id(), sceneId: current.id, kind:"action", text:direction,
        sourceStart:start, sourceEnd:labelStart});
      let entity = entities.find(item => item.kind === "character" && item.name === name);
      if (!entity) {
        entity = { id: id(), kind: "character", name };
        entities.push(entity);
      }
      beats.push({ id: id(), sceneId: current.id, kind: "dialogue", text, sourceStart: start, sourceEnd: end,
        speakerId: entity.id, characterIds: [entity.id] });
    }
  }
  return { id: id(), scriptRevision, entities, beats, scenes };
}
