import { expect, it } from "vitest";
import { directionHistory, directionTrace } from "./direction-trace";
import type { ProjectWorkspace } from "./types/domain";

const id = "a23e4567-e89b-42d3-a456-426614174000";
const sha = "a".repeat(64);
const shot = {id: "s", episodeId: "e", performanceSheet: { technique: {
  eventId: id, purpose: "prop", projectId: "p", shotId: "s", instruction: "private-note",
} } };
const ws = {project: {id:"p"}, shots:[shot], takes:[]} as unknown as ProjectWorkspace;

it("carries the application id but no lesson content and never infers an event from an old job", () => {
  expect(directionTrace(ws,ws.shots[0]!,false)).toBeUndefined();
  const direction = directionTrace(ws,ws.shots[0]!,true);
  expect(direction).toEqual({eventId:id,purpose:"prop",actors:0});
  const job = {id:"j", shotId:"s", projectId:"p", kind:"video", inputSha256:sha,
    providerSnapshot:JSON.stringify({taskOrigin:{projectId:"p",kind:"video",shotId:"s",episodeId:"e"},
      controlPlan:{direction,prompt:sha}})};
  const history = directionHistory({...ws, jobs:[job, {...job,providerSnapshot:"{}"}]} as unknown as ProjectWorkspace);
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({live:true,name:"道具",taskAccepted:false});
  expect(history[0]?.clip).toBeUndefined();
  expect(JSON.stringify(history)).not.toContain("private-note");
});
