import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it} from "vitest";
import {persistLastProject,readLastProject} from "./last-project";
it("stores exact v4 project identity, overwrites only app reference, refuses moved or invalid project",async()=>{
 const root=await mkdtemp(join(tmpdir(),"aivora-last-"));
 try{
  const record=join(root,"last.json"),a=join(root,"project-A"),b=join(root,"project-B");
  await mkdir(a);await mkdir(b);await writeFile(join(a,"project.v4.sqlite"),"fixture");await writeFile(join(b,"project.v4.sqlite"),"fixture");
  expect(await readLastProject(record)).toBeUndefined();
  await persistLastProject(record,{directory:a,projectId:"A"});expect(await readLastProject(record)).toEqual({directory:a,projectId:"A"});
  await persistLastProject(record,{directory:b,projectId:"B"});expect(await readLastProject(record)).toEqual({directory:b,projectId:"B"});
  await rm(b,{recursive:true});await expect(readLastProject(record)).rejects.toThrow(/移动或缺失/);
 }finally{await rm(root,{recursive:true,force:true});}
});
