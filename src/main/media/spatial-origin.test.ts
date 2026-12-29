import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { saveContentAddressedBytes } from "../storage/cas-file";
import { assertRealContactMedia } from "./spatial-origin";

it("recognizes renamed or unbound previews by content and does not classify unknown pictures by colour",()=>{
  const dirPath=mkdtempSync(join(tmpdir(),"aivora-spatial-source-"));
  try {
    const ws={dirPath,takes:[],shots:[]} as unknown as ProjectWorkspace;
    const goal=saveContentAddressedBytes(dirPath,Buffer.from("proxy"),".png","spatial3d_last_");
    const clip=saveContentAddressedBytes(dirPath,Buffer.from("preview"),".mp4","spatial3d_");
    expect(()=>assertRealContactMedia(ws,goal.mediaSha256,"image")).toThrow(/3D/);
    expect(()=>assertRealContactMedia(ws,clip.mediaSha256,"video")).toThrow(/3D/);
    expect(()=>assertRealContactMedia(ws,"1".repeat(64),"image")).not.toThrow();
  } finally { rmSync(dirPath,{recursive:true,force:true}); }
});
