export type InFlightCancelState = { projectId: string; controller: AbortController; dispatched: boolean; cancelledByUser: boolean };

export function cancelQueuedJob(states: Map<string, InFlightCancelState>, projectId: string, jobId: string): { ok: boolean; message: string } {
  const state = states.get(jobId);
  if (!state || state.projectId !== projectId) return { ok: false, message: "该任务当前未在本地排队或运行中" };
  state.cancelledByUser = true;
  state.controller.abort();
  return state.dispatched
    ? { ok: true, message: "已请求停止本地等待。服务方可能仍在处理和计费，请核对原任务，不要重复提交。" }
    : { ok: true, message: "已请求取消排队，本次尚未发送。请以任务和预算记录为准。" };
}
