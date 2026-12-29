import { expect, it } from "vitest";
import { firstInkFrame, InkProtectionSchema, matchedPrefix, type InkProtection } from "./paper-protection";
import { inkFrame, inkReading, type InkKey } from "./paper-ink";

const lock: InkProtection = { sourceTakeId:"tk_v5", sourceSha:"a".repeat(64), candidateSha:"b".repeat(64),
  fps:24, count:96, start:0, endExclusive:51, origin:"locked-tail" };

it("retains a half-open prefix without guessing from text or fallback fps", () => {
  expect(firstInkFrame(lock, lock.candidateSha)).toBe(51);
  expect(() => firstInkFrame(lock, lock.sourceSha)).toThrow();
  expect(() => firstInkFrame(undefined, lock.candidateSha)).toThrow();
  expect(InkProtectionSchema.safeParse({...lock, endExclusive:96}).success).toBe(false);
  expect(InkProtectionSchema.safeParse({...lock, fps:25}).success).toBe(false);
});

it("does not shorten an observed hold and rejects early mismatches", () => {
  const source = Array.from({length:96}, (_,n) => String(n));
  const candidate = source.map((s,i) => i < 53 ? s : "new");
  expect(matchedPrefix(source,candidate,51)).toBe(53);
  expect(() => matchedPrefix(source,source,51)).toThrow();
  candidate[50] = "wrong";
  expect(() => matchedPrefix(source,candidate,51)).toThrow();
});

const key: InkKey = { frame:51, corners:[[0,0],[1,0],[1,1],[0,1]], reveal:100,
  mask:[[0,0],[0.2,0],[0.2,0.6],[0,0.6]], page:[[0.8,0],[0.8,1]] };
it("separates the extended sheet from actual marked occlusion and follows held ticks", () => {
  const texture = new Uint8Array(512*256).fill(255);
  const check = {visible:false,occluded:false};
  const p = inkFrame(key, texture, 100,100,check);
  expect(check).toEqual({visible:true,occluded:true});
  expect(p[1010]).toBe(0);
  expect(p[1090]).toBe(0);
  expect(p[1040]).toBe(255);
  const keys = [key,{...key,frame:55}];
  const clear = {visible:true,occluded:false};
  const samples = new Map([[51,clear],[52,clear],[53,check],[54,clear],[55,clear]]);
  const ticks = [51,52,53,54,54,55];
  expect(inkReading(keys,ticks,"信",samples)).toEqual({openFrames:6,clearFrames:3,clearTicks:"110111",targetSec:2});
  expect(inkReading(keys.map(k=>({...k,page:undefined})),ticks,"信",samples).clearFrames).toBeNull();
});
