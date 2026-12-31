import { EventEmitter } from "node:events";
import type { UtilityProcess } from "electron";
import { describe, expect, it, vi } from "vitest";
import { WorkerClient } from "./worker-client";

vi.mock("electron", () => ({
  utilityProcess: { fork: () => { throw new Error("test must use injected fork"); } },
}));

class FakeUtilityProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  killed = false;
  onPost?: (msg: { id: string; request: { kind: string } }) => void;

  postMessage(msg: { id: string; request: { kind: string } }): void {
    this.onPost?.(msg);
  }
  kill(): boolean {
    this.killed = true;
    this.emit("exit", 1);
    return true;
  }
}

describe("WorkerClient bounded crash-restart supervisor", () => {
  it("recovers transparently after unexpected crashes within budget, trips circuit breaker after maxRestarts, and resets on manual reopen", async () => {
    let clock = 1_000;
    let currentChild: FakeUtilityProcess | undefined;
    const exits: { code: number; count: number; tripped: boolean }[] = [];

    const client = new WorkerClient("worker.js", {}, {
      maxRestarts: 2,
      windowMs: 30_000,
      now: () => clock,
      onUnexpectedExit: (code, count, tripped) => exits.push({ code, count, tripped }),
      fork: () => {
        const proc = new FakeUtilityProcess();
        currentChild = proc;
        proc.onPost = ({ id, request }) => {
          if (request.kind === "close") {
            proc.emit("message", { id, ok: true, response: { kind: "closed" } });
            proc.emit("exit", 0);
          } else {
            proc.emit("message", { id, ok: true, response: { kind: "closed" } });
          }
        };
        queueMicrotask(() => proc.emit("message", { ready: true }));
        return proc as unknown as UtilityProcess;
      },
    });

    expect((await client.request({ kind: "snapshot" })).kind).toBe("closed");

    // Crash #1 -> transparent restart succeeds
    clock += 1_000;
    currentChild!.emit("exit", 139);
    expect(client.connected).toBe(false);
    expect(client.supervisorTripped).toBe(false);
    expect((await client.request({ kind: "snapshot" })).kind).toBe("closed");

    // Crash #2 -> transparent restart succeeds (at limit = 2)
    clock += 1_000;
    currentChild!.emit("exit", 139);
    expect(client.supervisorTripped).toBe(false);
    expect((await client.request({ kind: "snapshot" })).kind).toBe("closed");

    // Crash #3 within 30s -> circuit breaker trips!
    clock += 1_000;
    currentChild!.emit("exit", 139);
    expect(client.supervisorTripped).toBe(true);
    await expect(client.request({ kind: "snapshot" })).rejects.toThrow(/已暂停自动拉起/);
    expect(exits.at(-1)).toEqual({ code: 139, count: 3, tripped: true });

    // Manual resetSupervisor (on user reopen) restores operation
    client.resetSupervisor();
    expect(client.supervisorTripped).toBe(false);
    expect((await client.request({ kind: "snapshot" })).kind).toBe("closed");
    await client.shutdown();
  });
});
