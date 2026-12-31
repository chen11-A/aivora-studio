import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect,it } from "vitest";
import { createProject,openProject } from "../core/repository";
import { copyProject } from "../core/project-copy";
import { instanceKey } from "../core/instance";
import { bindRequest,ownsRequest } from "./request-owner";

it("cold copies preserve logical identity without inheriting pending requests",async()=>{
  const root=mkdtempSync(join(tmpdir(),"v4-copy-"));
  const source=join(root,"source"), owners=join(root,"owners");
  try {
    const repo=createProject(source,{title:"同名",episodes:[{id:"ep",title:"一"}],timeline:null});
    try {
      const id=repo.snapshot().project.id;
      bindRequest(owners,"order",repo.instance);
      const target=await copyProject(source,root);
      expect(target.projectId).toBe(id);
      expect(ownsRequest(owners,"order",instanceKey(target.directory))).toBe(false);
      expect(()=>bindRequest(owners,"order",instanceKey(target.directory))).toThrow();
      expect(ownsRequest(owners,"order",repo.instance)).toBe(true);
      expect(()=>openProject(target.directory,undefined,"wrong")).toThrow(/ID/);
      await expect(copyProject(source,source)).rejects.toThrow();
      const restored=openProject(target.directory,undefined,id);
      try { expect(restored.snapshot().revision).toBe(repo.snapshot().revision); }
      finally { restored.close(); }
    } finally { repo.close(); }
  } finally { rmSync(root,{recursive:true,force:true}); }
});

it("last command failure rolls back registrations including operation receipts",()=>{
  const root=mkdtempSync(join(tmpdir(),"v4-batch-"));
  const repo=createProject(root,{title:"原名",episodes:[{id:"ep",title:"一"}],timeline:null});
  try {
    const before=repo.snapshot();
    const op={operationId:"first",expectedRevision:before.revision,command:{type:"addEpisode" as const,episode:{id:"two",title:"二"}}};
    expect(()=>repo.commitAssetBundle(before.revision,()=>{
      repo.execute(op);
      throw Error("末件失败");
    })).toThrow("末件失败");
    expect(repo.snapshot()).toEqual(before);
    expect(repo.execute(op).revision).toBe(before.revision+1);
  } finally { repo.close();rmSync(root,{recursive:true,force:true}); }
});
