import {describe, expect, it, vi} from "vitest";
import {finishLocalShutdown} from "./local-shutdown";
describe("desktop exit after local worker and disposable preview cleanup",()=>{
  it("quits only after worker and cache cleanup settle",async()=>{
    const calls:string[]=[];
    await finishLocalShutdown(async()=>{calls.push("worker");},async()=>{calls.push("preview");},
      ()=>{calls.push("quit");},()=>{throw Error("unexpected cleanup failure");});
    expect(calls).toEqual(["worker","preview","quit"]);
  });
  it("does not leave a hidden Electron process when Windows denies preview cache removal",async()=>{
    const error=Object.assign(new Error("preview file is busy"),{code:"EBUSY"});
    const quit=vi.fn(),report=vi.fn(),worker=vi.fn(async()=>{});
    await finishLocalShutdown(worker,async()=>{throw error;},quit,report);
    expect(worker).toHaveBeenCalledOnce();expect(report).toHaveBeenCalledOnce();expect(report).toHaveBeenCalledWith("preview",error);expect(quit).toHaveBeenCalledOnce();
  });
  it("still attempts cache cleanup and quits after a worker shutdown error",async()=>{
    const error=Error("worker exit failed");
    const clear=vi.fn(async()=>{}),quit=vi.fn(),report=vi.fn();
    await finishLocalShutdown(async()=>{throw error;},clear,quit,report);
    expect(clear).toHaveBeenCalledOnce();expect(report).toHaveBeenCalledOnce();expect(report).toHaveBeenCalledWith("worker",error);expect(quit).toHaveBeenCalledOnce();
  });
});
