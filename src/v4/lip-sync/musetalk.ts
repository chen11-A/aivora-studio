import {access,lstat,writeFile} from "node:fs/promises";
import {constants} from "node:fs";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {checkAbort,runMedia} from "../media/process";

// Fixed runner; never executes renderer-supplied commands, scripts, paths, tags or model IDs.
const podman="/usr/bin/podman";
export const museTalkRevision="69963839c0cdb66f63a6530c98a329dc3015138b";
export type LipTask={input:string;output:string;frames:number;fps:number;spoken:[number,number][]};
export type LipRunner={imageId:string;run(task:LipTask,signal?:AbortSignal):Promise<void>};
const driver=String.raw`
import hashlib,json,os,runpy,sys
from pathlib import Path
import cv2,numpy as np,torch
if not torch.cuda.is_available(): raise RuntimeError("CUDA unavailable")
if hashlib.sha256(Path("scripts/inference.py").read_bytes()).hexdigest()!="aaf9c8289c8f07eaf00b87fb11442ac0e1005ac4e2f469966ae3dab2dc4a03aa": raise ValueError("wrong official inference revision")
from musetalk.utils import blending,preprocessing
from musetalk.utils.audio_processor import AudioProcessor
job=json.loads(Path("/input/job.json").read_text())
n=job["frames"]
detect=preprocessing.fa.face_detector.detect_from_batch
previous=None
def single_face(images):
    global previous
    found=detect(images)
    for faces in found:
        if len(faces)!=1: raise ValueError("single visible face required on every frame")
        box=np.array(faces[0][:4])
        if previous is not None:
            overlap=np.minimum(box[2:],previous[2:])-np.maximum(box[:2],previous[:2])
            if np.any(overlap<=0): raise ValueError("discontinuous visible face")
        previous=box
    return found
preprocessing.fa.face_detector.detect_from_batch=single_face
real_landmarks=preprocessing.get_landmark_and_bbox
def landmarks(images,*args,**kwargs):
    coords,frames=real_landmarks(images,*args,**kwargs)
    if len(images)!=n or len(coords)!=n or len(frames)!=n or any(tuple(c)==tuple(preprocessing.coord_placeholder) for c in coords):
        raise ValueError("incomplete face track")
    return coords,frames
preprocessing.get_landmark_and_bbox=landmarks
get_chunks=AudioProcessor.get_whisper_chunk
def chunks(*a,**kw):
    value=get_chunks(*a,**kw)
    if len(value)!=n: raise ValueError("voice frames do not cover source exactly; no cycling")
    return value
AudioProcessor.get_whisper_chunk=chunks
blend=blending.get_image
index=0
changed=0
os.mkdir("/output/frames")
def render(original,predicted,box,*a,**kw):
    global index,changed
    if index>=n: raise ValueError("source cycling not allowed")
    speaking=any(start<=index<end for start,end in job["spoken"])
    if speaking:
        reference=original.copy()
        output=blend(original,predicted,box,*a,**kw)
        x1,y1,x2,y2=box
        if not np.array_equal(reference[y1:y2,x1:x2], output[y1:y2,x1:x2]): changed+=1
    else:
        output=original
    if not cv2.imwrite("/output/frames/%08d.png"%index,output): raise IOError("frame write")
    index+=1
    return output
blending.get_image=render
sys.argv=["scripts.inference","--inference_config","/input/task.json","--result_dir","/output/results","--unet_model_path","models/musetalkV15/unet.pth","--unet_config","models/musetalkV15/musetalk.json","--version","v15","--batch_size","1"]
runpy.run_module("scripts.inference",run_name="__main__")
if index!=n or changed==0 or not Path("/output/results/v15/lips.mp4").is_file():
    raise RuntimeError("missing pictures, incomplete face track, or no raw face changes during dialogue")
import subprocess
subprocess.run(["ffmpeg","-v","error","-nostdin","-n","-framerate",str(job["fps"]),"-start_number","0","-i","/output/frames/%08d.png","-vf","setsar=1","-c:v","libx264","-pix_fmt","yuv420p","-crf","0","-video_track_timescale","240000","/output/picture.mp4"],check=True)
`;
export async function installedMuseTalk():Promise<LipRunner>{
 const imageId=process.env.AIVORA_V4_MUSETALK_IMAGE??"";
 if(process.platform!=="linux"||process.getuid?.()===0||!/^sha256:[a-f0-9]{64}$/.test(imageId))throw Error("未配置已核准的本地 MuseTalk 1.5 镜像摘要。本功能需 Linux、NVIDIA GPU 与离线模型；未生成或调用云服务。");
 await access(podman,constants.X_OK).catch(()=>{throw Error("本地缺少 /usr/bin/podman；没有下载模型或切换服务。");});
 // Force local storage, even when caller's Podman defaults to a remote connection.
 const base=["--remote=false"];
 const id=(await runMedia(podman,[...base,"image","inspect","--format","{{.ID}}",imageId.slice(7)],AbortSignal.timeout(10000))).trim().replace(/^sha256:/,"");
 if(id!==imageId.slice(7))throw Error("本地 MuseTalk 镜像与已核准摘要不匹配。");
 return {imageId,async run({input,output,frames,fps,spoken},signal){
  if([input,output].some(p=>p.includes(":")||p.includes(",")))throw Error("当前临时目录不适合隔离挂载。");
  await writeFile(join(input,"task.json"),JSON.stringify({task:{video_path:"/input/source.mp4",audio_path:"/input/voice.wav",result_name:"lips.mp4"}}),{flag:"wx"});
  await writeFile(join(input,"job.json"),JSON.stringify({frames,fps,spoken}),{flag:"wx"});
  const name="aivora-lips-"+randomUUID(),deadline=AbortSignal.timeout(12*60*1000);
  const active=signal?AbortSignal.any([signal,deadline]):deadline;
  checkAbort(active);
  try{
   await runMedia(podman,[...base,"run","--rm","--pull=never","--network=none","--http-proxy=false","--read-only","--cap-drop=ALL","--security-opt=no-new-privileges","--userns=keep-id","--pids-limit=192","--memory=12g","--tmpfs=/tmp:rw,nosuid,nodev,size=512m","--device=nvidia.com/gpu=all","--name",name,
    "--env=HOME=/tmp","--env=HF_HUB_OFFLINE=1","--env=TRANSFORMERS_OFFLINE=1","--env=MPLCONFIGDIR=/tmp/mpl","--env=PYTHONDONTWRITEBYTECODE=1",
    "--volume",input+":/input:ro","--volume",output+":/output:rw","--workdir=/opt/MuseTalk","--entrypoint=python3",id,"-c",driver],active,()=>{});
   if(!(await lstat(join(output,"picture.mp4"))).isFile())throw Error("离线模型未产生有效画面。");
  }finally{
   // Killing an attached client alone can leave a container running.
   await runMedia(podman,[...base,"rm","--force","--ignore","--time=1",name],AbortSignal.timeout(10000));
  }
 }};
}
