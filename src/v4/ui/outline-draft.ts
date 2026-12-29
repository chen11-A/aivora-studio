import type { FilmBeat, FilmEntity, FilmOutline } from "../film";
import type { ProjectScene } from "../core";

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
    const dialogue = heading ? undefined : /^([^：:\s]{1,16})[：:]\s*(\S.*)$/u.exec(line);
    let beat: FilmBeat = { id: id(), sceneId: current.id, kind: "action", text: line,
      sourceStart: match.index!, sourceEnd: match.index! + raw.length };
    if (dialogue) {
      const name = dialogue[1]!;
      let entity = entities.find(item => item.kind === "character" && item.name === name);
      if (!entity) {
        entity = { id: id(), kind: "character", name };
        entities.push(entity);
      }
      beat = { ...beat, kind: "dialogue", text: dialogue[2]!, speakerId: entity.id };
    }
    beats.push(beat);
  }
  return { id: id(), scriptRevision, entities, beats, scenes };
}
