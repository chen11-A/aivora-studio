import { describe,it,expect } from "vitest";
import { runMedia } from "./process";

describe("media line protocol",()=>{
 it("removes only CR from Windows CRLF numeric fields, including split chunks and stderr",async()=>{
  const out:string[]=[],err:string[]=[];
  await runMedia(process.execPath,["-e",`process.stdout.write('best_effort_timestamp=0|duration=100\\r');setTimeout(()=>{process.stdout.write('\\nnb_samples=48\\r\\nfinal=9');process.stderr.write('report=1\\r\\nreport=2');},10);`],undefined,line=>out.push(line),line=>err.push(line));
  expect(out).toEqual(["best_effort_timestamp=0|duration=100","nb_samples=48","final=9"]);
  expect(err).toEqual(["report=1","report=2"]);
 });
});
