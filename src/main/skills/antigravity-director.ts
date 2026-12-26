import {
  ANTIGRAVITY_DIRECTOR_SOURCE,
  type DirectorSplitInput,
  type DirectorSplitResult,
} from "../../shared/director-web-handoff";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { DirectorWebHandoff } from "./director-web-handoff";
import { runAntigravityDirector } from "./antigravity-director-runner";

const fail = (message: string): DirectorSplitResult => ({ ok: false, message });

export class AntigravityDirector {
  private active?: { projectId: string; episodeId: string; controller: AbortController };

  constructor(private readonly execute = runAntigravityDirector) {}

  async run(input: DirectorSplitInput, openWorkspace: () => ProjectWorkspace,
    check?: (prompt?: string) => void): Promise<DirectorSplitResult> {
    if (input.antigravity?.kind === "cancel") {
      if (this.active?.projectId !== input.projectId || this.active.episodeId !== input.episodeId) {
        return fail("当前分集没有正在运行的 Antigravity 任务。");
      }
      this.active.controller.abort();
      return { ok: true, message: "已请求取消，当前镜头未改动。" };
    }
    if (input.antigravity?.kind !== "run" || input.webHandoff) return fail("无效的导演 Agent 请求。");
    if (this.active) return fail("已有 Antigravity 导演任务正在执行，请先完成或取消。");

    if (!check) return fail("缺少作品外发与费用授权，未启动 CLI。");
    const controller = new AbortController();
    this.active = { projectId: input.projectId, episodeId: input.episodeId, controller };
    // Each run has its own pending snapshot, independent of manual web imports.
    const handoff = new DirectorWebHandoff(ANTIGRAVITY_DIRECTOR_SOURCE);
    try {
      const guard = (prompt?: string) => {
        controller.signal.throwIfAborted();
        try { check(prompt); }
        catch (error) {
          const message = error instanceof Error ? error.message : "作品外发或预算不可核实。";
          throw Object.assign(Error(message), { name: "AntigravityTaskError" });
        }
      };
      guard();
      const prepared = handoff.run(openWorkspace(), { ...input, webHandoff: { kind: "prepare" } });
      if (!prepared.ok || !prepared.webHandoff) return prepared;
      const task = prepared.webHandoff;
      const checkTask = () => guard(task.prompt);
      checkTask();
      const reply = await this.execute(task, controller.signal, checkTask);
      if (controller.signal.aborted) return fail("已取消导演任务，当前镜头未改动。");
      // Re-open after execution: never accept a result against a stale script or assets.
      return handoff.run(openWorkspace(), {
        ...input,
        webHandoff: { kind: "import", ticket: task.ticket, reply },
      });
    } catch (error) {
      if (controller.signal.aborted) return fail("已取消导演任务，当前镜头未改动。");
      return fail(error instanceof Error && error.name === "AntigravityTaskError"
        ? error.message
        : "Antigravity 导演任务未完成，当前镜头未改动。请检查本机 CLI 和登录状态。");
    } finally {
      this.active = undefined;
    }
  }
}
