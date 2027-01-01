import type { DesktopResponse } from "../app/contracts";

type Update=Pick<Extract<DesktopResponse,{kind:"project"}>,"directory"|"instanceKey"|"snapshot">;

/** An IPC completion may refresh its owner. Only the explicit open/new operations can switch owners. */
export function acceptsProjectRefresh(owner:Update|undefined,response:Update){
  return !!owner && owner.directory===response.directory &&
    owner.instanceKey===response.instanceKey &&
    owner.snapshot.project.id===response.snapshot.project.id &&
    response.snapshot.revision>=owner.snapshot.revision;
}

export function episodeView(snapshot?:Update["snapshot"],selectedScene=""){
  const adoptedProposal = snapshot?.film.proposals.find(
    (item) => item.id === snapshot.film.adoptedProposalId && item.scriptRevision === snapshot.film.scriptRevision && item.outlineId === snapshot.film.outline?.id,
  );
  const activeEpisodeId = snapshot?.production.activeEpisodeId;
  const episodeScenes = snapshot?.scenes.filter((scene) => scene.episodeId === activeEpisodeId) ?? [];
  const effectiveSceneId = episodeScenes.some((scene) => scene.id === selectedScene) ? selectedScene : episodeScenes[0]?.id ?? "";
  const visibleScenes = (adoptedProposal ? snapshot?.film.outline?.scenes ?? [] : episodeScenes).filter((scene) => scene.episodeId === activeEpisodeId);
  const visibleShots = (adoptedProposal ? adoptedProposal.shots : snapshot?.shots ?? []).filter((shot) => visibleScenes.some((scene) => scene.id === shot.sceneId));
  return {adoptedProposal, activeEpisodeId, episodeScenes, effectiveSceneId, visibleScenes, visibleShots};
}
