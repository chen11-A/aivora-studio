import type {ProjectContent} from "./types";

/** An independent empty project scene can be removed without deleting film
 * material. Never cascade into shots, references or historical plans. Shared
 * by the renderer's affordance and the repository's actual mutation. */
export function emptySceneRemovalIssue<T>(content:ProjectContent<T>,sceneId:string):string|undefined{
 const scene=content.scenes.find(s=>s.id===sceneId);
 if(!scene)return "场次不存在。";
 if(scene.episodeId!==content.production.activeEpisodeId)return "只能删除当前分集的空场次。";
 if(content.shots.some(s=>s.sceneId===sceneId))return "场次已有镜头，不可作为空场删除。";
 if(content.stage.worlds.some(w=>w.sceneId===sceneId)||content.stage.bindings.some(b=>b.sceneId===sceneId))return "场次已有舞台或时间关联，不可作为空场删除。";
 if(content.film.outline?.scenes.some(s=>s.id===sceneId)||content.film.previousOutlines.some(o=>o.scenes.some(s=>s.id===sceneId))||
    content.film.proposals.some(p=>p.shots.some(s=>s.sceneId===sceneId)))return "场次已被确认的提纲或历史导演计划引用，不可作为空场删除。";
 if(scene.locationId)return "场次已关联场景实体，不可作为空场删除。";
 return undefined;
}
