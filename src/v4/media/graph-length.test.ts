import { expect, it } from "vitest";
import { needsGraphFile } from "./render";

it("counts both media paths and split-window filters when selecting graph file transport",()=>{
  const paths=Array.from({length:42},(_,i)=>"-i "+"素材/".repeat(80)+i+".mp4");
  expect(needsGraphFile(paths,["[0]null[v]"])).toBe(false);
  expect(needsGraphFile(paths,Array(42).fill("x".repeat(380)))).toBe(true);
  expect(needsGraphFile([],["x".repeat(32768)])).toBe(true);
});
