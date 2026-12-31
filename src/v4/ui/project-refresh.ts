import type { DesktopResponse } from "../app/contracts";

type Update=Pick<Extract<DesktopResponse,{kind:"project"}>,"directory"|"instanceKey"|"snapshot">;

/** An IPC completion may refresh its owner. Only the explicit open/new operations can switch owners. */
export function acceptsProjectRefresh(owner:Update|undefined,response:Update){
  return !!owner && owner.directory===response.directory &&
    owner.instanceKey===response.instanceKey &&
    owner.snapshot.project.id===response.snapshot.project.id &&
    response.snapshot.revision>=owner.snapshot.revision;
}
