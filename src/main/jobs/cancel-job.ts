export type InFlightCancelState = { projectId: string; controller: AbortController; dispatched: boolean; cancelledByUser: boolean };

export function cancelQueuedJob(states: Map<string, InFlightCancelState>, projectId: string, jobId: string): { ok: boolean; message: string } {
  const state = states.get(jobId);
  if (!state || state.projectId !== projectId) return { ok: false, message: "该任务当前未在本地排队或运行中" };
  state.cancelledByUser = true;
  state.controller.abort();
  return state.dispatched
    ? { ok: true, message: "远端任务已提交，已通知停止本地等待并保留任务号供稍后查单找回（防重复扣费）" }
    : { ok: true, message: "已取消排队中的任务并释放预占预算（未发送远端请求、0 扣费）" };
}
