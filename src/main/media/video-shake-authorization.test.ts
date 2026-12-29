import { motionReviewBasis } from "../../shared/motion-review";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { saveShotMotionReview } from "../storage/motion-review-store";
import { probeFfmpegStatus } from "./ffmpeg-locator";
import { renderShotSegment } from "./export-segment";

it("checks video shake approval before cache reuse and keeps unapproved camera motion source-only", async () => {
  const { ffmpegPath, ffprobePath } = await probeFfmpegStatus();
  if (!ffmpegPath || !ffprobePath) throw new Error("FFmpeg required");
  const dir = mkdtempSync(path.join(tmpdir(), "motion-"));
  const store = new ProjectStore(path.join(dir, "projects"));
  try {
    const video = path.join(dir, "bar.mp4");
    execFileSync(ffmpegPath, ["-v","error","-f","lavfi","-i","color=black:s=640x360:r=30:d=1,drawbox=x=120:y=0:w=20:h=360:c=white:t=fill,crop=480:270:x='2*n':y=0","-pix_fmt","yuv420p",video]);
    const ws = store.createProject({ name: "标尺", aspectRatio: "16:9" });
    const projectId = ws.project.id, shotId = ws.shots[0]!.id;
    store.importShotTakeFromPath({projectId, shotId, kind:"video",sourceFilePath:video,durationSec:1});
    store.updateShot({projectId,shotId,durationSec:1,trimInSec:0,trimOutSec:1,cameraMove:"缓推",impactFx:"none"});
    const render = async (still = false) => {
      const current = store.openProject(projectId);
      const shot = current.shots[0]!;
      const take = current.takes.find(t => still ? t.kind === "image" && t.mediaPath.endsWith(".png") : t.id === shot.selectedVideoTakeId)!;
      const file = await renderShotSegment({dir,index:0,shot,take,speechTake:null,projectDir:ws.dirPath,aspectRatio:"16:9",ffmpegPath,ffprobePath});
      const row = execFileSync(ffmpegPath, ["-v","error","-i",path.join(dir,file),"-vf","crop=1920:2:0:540,format=gray","-f","rawvideo","-"]);
      return Array.from({length:30},(_,i)=>row.subarray(i*3840,i*3840+1920).findIndex(x=>x>128));
    };
    const source = await render();
    console.log("source",JSON.stringify(source));
    source.forEach((x,i)=>expect(Math.abs(x-(480-i*8))).toBeLessThanOrEqual(2));
    store.updateShot({projectId,shotId,impactFx:"shake_heavy"});
    await expect(render()).rejects.toThrow(/授权|复核/);
    const shakeWorkspace = store.openProject(projectId);
    const shakeShot = shakeWorkspace.shots.find(s => s.id === shotId)!;
    const shakeBasis = motionReviewBasis(shakeShot, shakeWorkspace.takes.find(t => t.id === shakeShot.selectedVideoTakeId)!);
    const review = {projectId,shotId,expectedBasis:shakeBasis,sourceMotionType:"source_video_motion",primaryExecutor:"source_video_motion",overlayApproved:true,approvalNote:"测试震屏"} as const;
    saveShotMotionReview(store,review);
    const approved = await render();
    console.log("approved",JSON.stringify(approved));
    expect(approved.some((x,i)=>Math.abs(x-source[i]!)>20)).toBe(true);
    saveShotMotionReview(store,{...review,overlayApproved:false});
    await expect(render()).rejects.toThrow(/授权|复核/);
    saveShotMotionReview(store,review);
    const take = store.openProject(projectId).takes.find(t=>t.kind==="video")!;
    appendFileSync(path.join(ws.dirPath,take.mediaPath),"changed");
    await expect(render()).rejects.toThrow(/失效|变化/);
    const image = path.join(dir,"bar.png");
    execFileSync(ffmpegPath, ["-v","error","-i",video,"-frames:v","1",image]);
    store.importShotTakeFromPath({projectId,shotId,kind:"image",sourceFilePath:image});
    store.updateShot({projectId,shotId,impactFx:"none",cameraMove:"缓推"});
    const still = await render(true);
    console.log("still",JSON.stringify(still));
    still.forEach((x,i)=>expect(Math.abs(x-(480-480*0.12*i/29))).toBeLessThan(4));
  } finally {
    store.closeAll();
    rmSync(dir,{recursive:true,force:true});
  }
},60000);
