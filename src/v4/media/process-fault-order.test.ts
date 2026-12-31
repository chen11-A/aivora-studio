import {EventEmitter} from "node:events";
import {PassThrough} from "node:stream";
import {spawn} from "node:child_process";
import {describe,expect,it,vi} from "vitest";
import {runMedia,runMediaBuffer} from "./process";

// Deterministic child event ordering only: no network, subprocess or user media.
vi.mock("node:child_process",()=>({spawn:vi.fn()}));
function localChild(){
 const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),kill:vi.fn()});
 vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
 return child;
}

describe("media helper first fault survives a later analysis deadline",()=>{
 it("keeps an actual line-evidence failure if optional abort occurs before process close",async()=>{
  const child=localChild(),deadline=new AbortController();
  const pending=runMedia("fixture",[],deadline.signal,()=>{throw Error("known actual PTS evidence mismatch");});
  const rejected=expect(pending).rejects.toThrow("known actual PTS evidence mismatch");
  child.stdout.write("invalid evidence\n");expect(child.kill).toHaveBeenCalledTimes(1);
  deadline.abort();child.emit("close",null);await rejected;
 });
 it("keeps an actual binary budget failure if optional abort occurs before process close",async()=>{
  const child=localChild(),deadline=new AbortController();
  const pending=runMediaBuffer("fixture",[],deadline.signal,3);
  const rejected=expect(pending).rejects.toThrow("媒体二进制输出超出内存上限");
  child.stdout.write(Buffer.from([0,1,2,3]));expect(child.kill).toHaveBeenCalledTimes(1);
  deadline.abort();child.emit("close",null);await rejected;
 });
 it.each(["text","buffer"])("ordinary user cancellation remains cancellation (%s)",async mode=>{
  const child=localChild(),user=new AbortController();
  const pending=mode==="text"?runMedia("fixture",[],user.signal):runMediaBuffer("fixture",[],user.signal);
  const rejected=expect(pending).rejects.toThrow("媒体操作已取消");
  user.abort();expect(child.kill).toHaveBeenCalledTimes(1);child.emit("close",null);await rejected;
 });
 it.each(["text","buffer"])("secondary child error does not replace a prior user cancellation (%s)",async mode=>{
  const child=localChild(),user=new AbortController();
  const pending=mode==="text"?runMedia("fixture",[],user.signal):runMediaBuffer("fixture",[],user.signal);
  const rejected=expect(pending).rejects.toThrow("媒体操作已取消");
  user.abort();child.emit("error",Error("secondary process-exit error"));child.emit("close",null);await rejected;
 });
 it.each(["text","buffer"])("ordinary successful result remains valid (%s)",async mode=>{
  const child=localChild(),signal=new AbortController().signal;
  const pending=mode==="text"?runMedia("fixture",[],signal):runMediaBuffer("fixture",[],signal);
  child.stdout.write(Buffer.from("ok"));child.emit("close",0);
  const value=await pending;expect(typeof value==="string"?value:value.toString()).toBe("ok");expect(child.kill).not.toHaveBeenCalled();
 });
});
