import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { GlobalConfigStore } from "../storage/global-store";

export type BatchWorkspace = {
  workspace: ProjectWorkspace;
  shotsById: ReadonlyMap<string, Shot>;
  pendingByHash: ReadonlyMap<string, string>;
  previous?: ReadonlyMap<string, Shot>;
  catalog?: ReturnType<GlobalConfigStore["getSnapshot"]>;
  inspectOnly?: boolean;
  decisions?: import("./sample-approval").DecisionIndex;
};
