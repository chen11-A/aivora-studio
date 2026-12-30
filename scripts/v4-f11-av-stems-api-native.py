#!/usr/bin/env python3
"""F11 diagnostic only: real native Kdenlive receive two exact full-length stems.
GUI import/save/reopen via the original verified OTIO receiver path.
The actual Ut Video + PCM24 preset was independently measured on two
preserved native projects, exactly 64 pictures and 102400 samples/ch.
No edits to supplied original OTIO, generated receiver OTIO, or native XML.
"""
import hashlib
import json
import os
from pathlib import Path
from fractions import Fraction
import re
import subprocess
import sys
import time
import traceback
from array import array
from urllib.parse import unquote,urlparse
import xml.etree.ElementTree as ET
import pyatspi
appimage=Path(sys.argv[1]).resolve(strict=True)
outer=Path(sys.argv[2]).resolve(strict=True)
evidence=package=project=rendered=None
stage="initialization"
process=None
config="receiver-kdenliverc"
PRESET="Ut Video (utvideo+pcm_s24le)"
class NativeUiError(Exception):
    """A real error dialog must not be clicked away or mistaken for readiness."""


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def command(*args, timeout=60):
    return subprocess.run([str(a) for a in args], capture_output=True, check=True, timeout=timeout).stdout


def screenshot(name):
    # Ancillary diagnostics only: a missing screenshot does not replace assertions.
    try:
        command("import", "-window", "root", evidence / (name + ".png"), timeout=10)
    except Exception as err:
        print("screenshot unavailable:", err, flush=True)


def wait(description, probe, timeout=40):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process is not None and process.poll() is not None:
            raise RuntimeError(f"Kdenlive exited {process.returncode} while waiting for {description}")
        try:
            if process is not None:
                root = app()
                if root is not None:
                    reject_native_errors(root)
            result = probe()
            if result is not None and result is not False:
                return result
        except (RuntimeError, TypeError, AttributeError):
            pass  # transient AT-SPI object lifetime; report final tree if timed out
        time.sleep(0.25)
    raise RuntimeError("Timeout waiting for " + description)


def state(node, flag):
    return node.getState().contains(flag)


def walk(node, depth=0):
    if depth > 18:
        return
    yield node
    for index in range(min(node.childCount, 800)):
        try:
            child = node.getChildAtIndex(index)
        except (RuntimeError, TypeError):
            continue
        if child is not None:
            yield from walk(child, depth + 1)


def label(node):
    return (node.name or "").replace("&", "").replace("…", "...").split("\t")[0].strip().casefold()


def app():
    desktop = pyatspi.Registry.getDesktop(0)
    return next((child for child in desktop if "kdenlive" in label(child)), None)


def visible(root, predicate):
    return [n for n in walk(root) if state(n, pyatspi.STATE_SHOWING) and predicate(n)]


def unique(root, predicate):
    nodes = visible(root, predicate)
    return nodes[0] if len(nodes) == 1 else None


def reject_native_errors(root):
    # Exact v26.12.0 artifact 18261180388 had two actual Error — Kdenlive
    # dialogs, even though the underlying File menu still reported showing.
    errors = visible(root, lambda n: n.getRoleName() in ("dialog", "alert") and
                     ("error" in label(n) or "could not create" in label(n)))
    if errors:
        details = []
        for dialog in errors:
            details.extend(n.name for n in walk(dialog)
                           if n.name and state(n, pyatspi.STATE_SHOWING))
        raise NativeUiError("Native error dialog: " + " | ".join(details))


def preview_gl_ready(log_path):
    if not log_path.is_file():
        return False
    lines = log_path.read_text(errors="replace").splitlines()
    # Kdenlive's real OpenGLVideoWidget::initialize calls glGetString.
    # A Qt software raster scene graph is not sufficient evidence.
    return any("OpenGL renderer" in line and
               re.search(r"llvmpipe|softpipe", line, flags=re.IGNORECASE)
               for line in lines)


def click(node, button=1):
    # Actual accessible component geometry, not assumed screen coordinates.
    rect = node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
    require(rect.width > 0 and rect.height > 0 and rect.x >= 0 and rect.y >= 0, "Accessible control is not on screen")
    x, y = rect.x + rect.width // 2, rect.y + rect.height // 2
    command("xdotool", "mousemove", x, y, "click", button)


def diagnostics():
    try:
        root = app()
        if root is not None:
            lines = [f"{n.getRoleName()}: {n.name!r} showing={state(n, pyatspi.STATE_SHOWING)}" for n in walk(root)]
            (evidence / "accessibility-tree.txt").write_text("\n".join(lines), encoding="utf-8")
    except Exception as error:
        print("AT-SPI diagnostic failed:", error, flush=True)
    for cmd, path in [(("xwininfo", "-root", "-tree"), "windows.txt"), (("xdotool", "getwindowfocus", "getwindowname"), "focus.txt")]:
        try:
            (evidence / path).write_bytes(command(*cmd))
        except Exception:
            pass
    screenshot("last-screen")


def find_file_menu():
    return unique(app(), lambda n: label(n) == "file" and n.getRoleName() == "menu item"
                  and state(n, pyatspi.STATE_ENABLED)) if app() else None


def open_menu(item):
    menu = wait("visible File menu", find_file_menu)
    click(menu)
    def action():
        if not app():
            return None
        return unique(app(), lambda n: label(n).rstrip(".") == item and
                      n.getRoleName() in ("menu item", "push button", "menu"))
    match = wait("visible File menu action " + item, action)
    screenshot("menu-" + ("import" if item.startswith("opentimelineio") else "save"))
    click(match)


def enter_file(dialog, filename, button):
    def editable(node):
        return state(node, pyatspi.STATE_EDITABLE) and node.getRoleName() in ("text", "entry")
    candidates = visible(dialog, lambda node: editable(node) and label(node).rstrip(":") in ("file name", "filename", "name"))
    if len(candidates) != 1:
        candidates = visible(dialog, lambda node: editable(node) and state(node, pyatspi.STATE_FOCUSED))
    require(len(candidates) == 1, "File dialog path control is ambiguous or inaccessible")
    target = candidates[0]
    target.queryEditableText().setTextContents(str(filename))
    require(target.queryText().getText(0, -1) == str(filename), "Exact Unicode path was not entered")
    submit = unique(dialog, lambda n: label(n) == button and n.getRoleName() == "push button" and state(n, pyatspi.STATE_ENABLED))
    require(submit is not None, f"Accessible {button} button missing or disabled")
    click(submit)



def decode_ids(path):
    # Reduce each frame to small gray cells independently of H.264/YUV color
    # conversion. Inverted bottom half rejects black/frozen ambiguous markers.
    pixels = command("ffmpeg", "-v", "error", "-i", path, "-map", "0:v:0",
                     "-vf", "scale=80:40:flags=area,format=gray",
                     "-pix_fmt", "gray", "-f", "rawvideo", "-threads", "1", "-")
    size = 80 * 40
    require(len(pixels) % size == 0, "Decoded frame length is invalid")
    ids, malformed = [], []
    for n in range(len(pixels) // size):
        value = 0
        for b in range(8):
            x = 10 * b + 5
            top, bottom = pixels[n*size + 10*80 + x], pixels[n*size + 30*80 + x]
            if not ((top < 70 and bottom > 180) or (top > 180 and bottom < 70)):
                malformed.append([n, b, top, bottom])
            if top > 128:
                value |= 1 << b
        ids.append(value)
    return ids, malformed


def probe(path):
    return json.loads(command("ffprobe", "-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", path))


def hashes():
    return {str(path.relative_to(package)): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in package.rglob("*") if path.is_file()}


def close_editor():
    global process
    command("xdotool", "key", "ctrl+q")
    process.wait(timeout=30)
    require(process.returncode == 0, "Native editor did not close cleanly")
    process = None




def checkpoint(result):
    (evidence/"result.json").write_text(json.dumps(result,indent=2,ensure_ascii=False))
    print(json.dumps(result,ensure_ascii=False),flush=True)


def read_pcm(path):
    # Compare canonical source bit depth with decoded native lossless audio.
    # No forced sample-rate or channel conversion; probe gates those first.
    return command("ffmpeg","-v","error","-i",path,"-map","0:a:0","-c:a","pcm_s16le","-f","s16le","-")


def unpack_pcm(raw):
    require(len(raw)%4==0,"PCM16 stereo has a partial sample frame")
    a=array("h");a.frombytes(raw)
    if sys.byteorder!="little":
        a.byteswap()
    return a[::2],a[1::2]


def sha(b):
    return hashlib.sha256(b).hexdigest()



def frame_number(value, fps):
    require(value is not None,"Native MLT range missing")
    if re.fullmatch(r"\d+",value):
        return int(value)
    if re.fullmatch(r"\d+:\d+:\d+:\d+",value):
        h,m,s,f=map(int,value.split(":"))
        return round((h*3600+m*60+s)*fps)+f
    h,m,s=value.replace(",",".").split(":")
    return round((int(h)*3600+int(m)*60+Fraction(s))*fps)



def import_save_reopen(result):
    global stage,process
    stage="launch/actual GUI"
    with (evidence/"gui.log").open("wb") as log:
        process=subprocess.Popen([str(appimage),"--no-welcome","--config",config],stdout=log,stderr=subprocess.STDOUT)
        wait("Kdenlive AT-SPI registration",app,timeout=70)
        wait("main File menu",find_file_menu,timeout=60)
        wait("actual monitor OpenGL renderer",lambda:preview_gl_ready(evidence/"gui.log"),timeout=60)
        result["preview_ready"]=True;checkpoint(result)
        stage="native GUI File > OTIO Import"
        screenshot("before-import")
        open_menu("opentimelineio import")
        d=wait("native OpenTimelineIO Import",lambda:unique(app(),lambda n:n.getRoleName()=="dialog" and label(n)=="opentimelineio import — kdenlive"))
        enter_file(d,package/"timeline.otio","open")
        def no_modal():
            return not visible(app(),lambda n:n.getRoleName() in ("dialog","alert","file chooser") and
                       (state(n,pyatspi.STATE_MODAL) or label(n) in ("importing opentimelineio","importing opentimelineio — kdenlive","opentimelineio import — kdenlive")))
        time.sleep(3)
        wait("real import dialogs closed",no_modal,timeout=90)
        screenshot("after-import")
        stage="native GUI Save As"
        open_menu("save as")
        d=wait("native Save As dialog",lambda:unique(app(),lambda n:n.getRoleName() in ("dialog","file chooser") and
                     any(label(c)=="save" for c in visible(n,lambda c:c.getRoleName()=="push button"))))
        enter_file(d,project,"save")
        wait("native project saved",lambda:project.is_file() and project.stat().st_size>1000)
        screenshot("after-save");result["native_saved"]=True;checkpoint(result)
        result["native_project_sha256_after_save"]=sha(project.read_bytes())
        stage="close original editor"
        close_editor()
    stage="native GUI reopen"
    with (evidence/"reopen.log").open("wb") as log:
        process=subprocess.Popen([str(appimage),"--no-welcome","--config",config,str(project)],stdout=log,stderr=subprocess.STDOUT)
        wait("reopened application",app,timeout=70)
        wait("reopened main File menu",find_file_menu,timeout=60)
        wait("reopened actual monitor OpenGL renderer",lambda:preview_gl_ready(evidence/"reopen.log"),timeout=60)
        wait("reopened named received project",lambda:unique(app(),lambda n:n.getRoleName()=="frame" and "received" in label(n)),timeout=60)
        time.sleep(2);wait("no reopened modal",no_modal,timeout=60)
        screenshot("after-reopen")
        result["native_reopened"]=True;checkpoint(result)
        close_editor()
    result["native_project_sha256_after_reopen"]=sha(project.read_bytes())



def filesha(path):
    return sha(path.read_bytes())


def directory_hashes(root):
    return {str(p.relative_to(root)):filesha(p) for p in root.rglob("*") if p.is_file()}


def pcm_array(raw):
    require(len(raw)%2==0,"Partial s16 sample")
    values=array("h");values.frombytes(raw)
    if sys.byteorder!="little":values.byteswap()
    return values


def raw_s16(values):
    a=array("h",values)
    if sys.byteorder!="little":a.byteswap()
    return a.tobytes()


def exact_float(raw):
    floats=array("f",(v/32768 for v in pcm_array(raw)))
    if sys.byteorder!="little":floats.byteswap()
    return floats.tobytes()


def exact_s24(raw):
    return b"".join(b"\x00"+raw[i:i+2] for i in range(0,len(raw),2))


def read_float(path):
    return command("ffmpeg","-v","error","-i",path,"-map","0:a:0","-c:a","pcm_f32le","-f","f32le","-")


def check_file_hashes(root,manifest):
    for m in manifest["media"]:
        file=root/m["path"]
        require(file.is_file() and file.stat().st_size==m["byteLength"] and filesha(file)==m["sha256"],"Canonical package media byte identity changed")
    require(filesha(root/"timeline.otio")==manifest["timelineSha256"],"Canonical timeline hash changed")


def fixture(expected,original,receiver):
    """Check actual AV backend root, original canonical package, v2 video
    occurrence PTS/duration and raw independently rendered PCM stems."""
    original_root=package/"original"
    check_file_hashes(original_root,original)
    require(receiver["schema"]=="aivora-kdenlive-exact-av-stems-v1" and receiver["originalPackage"]=="original","Not actual AV candidate root")
    require(expected["totalSamples"]==102400 and expected["frames"]==64 and expected["sampleRate"]==48000,"Unexpected test dimensions")
    require(filesha(original_root/"manifest.json")==expected["originalManifestSha256"]==receiver["originalManifestSha256"] and
            filesha(original_root/"timeline.otio")==expected["originalTimelineSha256"]==receiver["originalTimelineSha256"] and
            filesha(package/"manifest.json")==expected["receiverManifestSha256"] and
            filesha(package/"timeline.otio")==expected["receiverTimelineSha256"]==receiver["timelineSha256"],"Original or AV manifest provenance changed")
    def spans_from_plan(plan):
        return [{"trackId":p["trackId"],"assetId":p["assetId"],"clipId":p["clipId"],"start":p["timelineStartTick"]//5,
                 "end":p["timelineEndTick"]//5,"source":p["sourceInTick"]//5} for p in plan["audioSpans"]]
    require(spans_from_plan(original["plan"])==expected["spans"],"Original full OTIO does not retain exact source sample spans")
    paths={m["assetId"]:m for m in original["media"]}
    require(set(paths)=={"v","a","b","c"},"Unexpected original media inventory")
    original_ids,original_bad=decode_ids(original_root/paths["v"]["path"])
    require(original_ids==list(range(90)) and not original_bad,"Original video source frame evidence differs")
    otio=json.loads((package/"timeline.otio").read_text())
    tracks=otio["tracks"]["children"]
    require([(x["name"],x["kind"],len(x["children"])) for x in tracks]==[("V1","Video",3),("A1","Audio",1),("A2","Audio",1)],"AV receiver timeline doesn't carry one picture track and two distinct stems")
    # Independent verification of the actual product v2 picture evidence.
    pos=0
    require(len(receiver["occurrences"])==len(expected["pictureRanges"])==3,"Expected three non-zero original picture ranges")
    for i,(occ,rng) in enumerate(zip(receiver["occurrences"],expected["pictureRanges"])):
        start,end=rng;count=end-start;template=tracks[0]["children"][i]
        require(occ["assetId"]=="v" and occ["originalPath"]=="original/"+paths["v"]["path"] and
            occ["originalSha256"]==paths["v"]["sha256"] and occ["sourceInFrame"]==start and occ["sourceOutFrameExclusive"]==end and
            occ["timelineStartFrame"]==pos and occ["frameCount"]==count and
            template["source_range"]["start_time"]["value"]==0 and template["source_range"]["duration"]["value"]==count and
            template["media_references"]["DEFAULT_MEDIA"]["target_url"]==occ["path"],"Original video occurrence or proxy timeline mapping changed")
        pos+=count
        path=package/occ["path"]
        require(path.is_file() and path.stat().st_size==occ["byteLength"] and filesha(path)==occ["sha256"],"Actual video proxy bytes changed")
        ids,bad=decode_ids(path)
        require(ids==list(range(start,end)) and not bad,"Actual zero-origin proxy has wrong source-frame IDs")
        raw=probe(path);stream=raw["streams"][0]
        presentation=occ["presentation"]
        require(stream["codec_name"]=="h264" and stream["avg_frame_rate"]=="30/1" and int(stream["nb_read_frames"])==count and
                stream["time_base"]==presentation["timeBase"] and int(stream["start_pts"])==presentation["startPts"]==0 and
                int(stream["duration_ts"])==presentation["durationTs"]==presentation["frameDurationTs"]*count and presentation["frameCount"]==count,
                "Actual proxy stream presentation total differs from v2 evidence")
        pts=json.loads(command("ffprobe","-v","error","-select_streams","v:0","-show_frames","-show_entries",
               "frame=best_effort_timestamp,duration,pkt_duration","-of","json",path))
        values=pts["frames"];step=presentation["frameDurationTs"]
        require(len(values)==count and all(int(f["best_effort_timestamp"])==j*step and
           int(f.get("duration",f.get("pkt_duration",-1)))==step and
           ("pkt_duration" not in f or int(f["pkt_duration"])==step) for j,f in enumerate(values)),"Actual proxy v2 final frame presentation missing")
        (evidence/("actual-proxy-"+str(i+1)+"-probe.json")).write_text(json.dumps(raw,indent=2))
        (evidence/("actual-proxy-"+str(i+1)+"-presentation.json")).write_text(json.dumps(pts,indent=2))
    require(pos==64,"Picture occurrence total changed")
    source_pcm={}
    source_evidence={s["assetId"]:s for s in receiver["audio"]["sources"]}
    require(set(source_evidence)=={"a","b","c"},"Stem API missing original audio sample evidence")
    for asset in ("a","b","c"):
        raw=read_pcm(original_root/paths[asset]["path"]);a=source_evidence[asset]
        require(len(raw)==expected["sourceSamples"]*4 and sha(raw)==expected["sourcePcmSha256"][asset] and
           a["originalPath"]=="original/"+paths[asset]["path"] and a["originalSha256"]==paths[asset]["sha256"] and
           a["codec"]=="pcm_s16le" and a["sampleRate"]==48000 and a["channels"]==2 and a["startSample"]==0 and a["sampleCount"]==96000,
           "Original actual PCM source samples/provenance mismatch")
        source_pcm[asset]=raw
    stems={}
    info={s["trackId"]:s for s in expected["stemInfo"]}
    require(len(receiver["audio"]["stems"])==2,"Missing actual API independent stems")
    for i,track in enumerate(("A1","A2")):
        stem=receiver["audio"]["stems"][i]
        clip=tracks[i+1]["children"][0]
        require(stem["trackId"]==track and clip["media_references"]["DEFAULT_MEDIA"]["target_url"]==stem["path"] and
              clip["source_range"]["start_time"]["value"]==0 and clip["source_range"]["start_time"]["rate"]==240000 and
              clip["source_range"]["duration"]["value"]==512000 and clip["source_range"]["duration"]["rate"]==240000,
              "Receiver audio is not a whole-track zero-origin sample-accurate clip")
        expected16=bytearray(102400*4)
        pieces=[p for p in expected["spans"] if p["trackId"]==track]
        expected_map=[]
        for span in pieces:
            n=span["end"]-span["start"];src=span["source"];m=paths[span["assetId"]]
            expected16[span["start"]*4:span["end"]*4]=source_pcm[span["assetId"]][src*4:(src+n)*4]
            expected_map.append({"clipId":span["clipId"],"assetId":span["assetId"],"originalPath":"original/"+m["path"],
               "originalSha256":m["sha256"],"sourceInSample":src,"sourceOutSampleExclusive":src+n,
               "timelineStartSample":span["start"],"timelineEndSampleExclusive":span["end"]})
        require(stem["spans"]==expected_map,"Product stem lost original source sample mapping")
        expected16=bytes(expected16)
        require(expected16==(evidence/("expected-"+track+".s16le")).read_bytes(),"Independent original sample expectation changed")
        expected32=exact_float(expected16)
        path=package/stem["path"]
        require(path.stat().st_size==stem["byteLength"] and filesha(path)==stem["sha256"]==info[track]["sha256"],"Actual AV stem bytes changed")
        p=probe(path);(evidence/("receiver-"+track+"-source-probe.json")).write_text(json.dumps(p,indent=2))
        audio=[s for s in p["streams"] if s["codec_type"]=="audio"]
        require(len(audio)==1 and audio[0]["codec_name"]=="pcm_f32le" and audio[0]["sample_rate"]=="48000" and
                audio[0]["channels"]==2 and audio[0].get("channel_layout") in (None,"unknown","stereo") and
                audio[0]["time_base"]=="1/48000" and int(audio[0]["duration_ts"])==102400,"Receiver stem actual float32 48k two-channel PCM differs")
        decoded=read_float(path)
        actual_file=(evidence/("actual-"+track+".f32le")).read_bytes()
        require(len(decoded)==102400*8 and decoded==actual_file==expected32==(evidence/("expected-"+track+".f32le")).read_bytes(),
                "Existing renderIndependentStem output differs from original source samples")
        e=stem["decoded"]
        require(e=={"codec":"pcm_f32le","sampleRate":48000,"channels":2,"startSample":0,"sampleCount":102400,"orderedPcmF32Sha256":sha(decoded)} and
                sha(decoded)==info[track]["f32leSha256"],"Product actual decoded stem evidence differs from raw PCM")
        stems[track]=expected16
    a,b=pcm_array(stems["A1"]),pcm_array(stems["A2"])
    values=[x+y for x,y in zip(a,b)]
    require(max(map(abs,values))==expected["peakAbsS16"]<32768,"Unexpected mix headroom")
    mix16=raw_s16(values);mixf32=exact_float(mix16);mix24=exact_s24(mix16)
    require(mix16==(evidence/"expected-mix.s16le").read_bytes() and sha(mix16)==expected["expectedMixS16Sha256"],"Expected mixed s16 data changed")
    require(mixf32==(evidence/"expected-mix.f32le").read_bytes()==(evidence/"actual-original-master.f32le").read_bytes() and
            sha(mixf32)==expected["expectedMixF32Sha256"]==expected["actualOriginalMasterF32Sha256"],"Existing renderPcm master differs from two independent stems")
    require(mix24==(evidence/"expected-mix.s24le").read_bytes() and sha(mix24)==expected["expectedMixS24Sha256"],"Expected mixed PCM24 changed")
    a1=[p for p in expected["spans"] if p["trackId"]=="A1"];a2=[p for p in expected["spans"] if p["trackId"]=="A2"]
    overlap=sum(max(0,min(x["end"],y["end"])-max(x["start"],y["start"])) for x in a1 for y in a2)
    require(overlap>0,"Fixture does not actually mix independent overlapping tracks")
    return source_pcm,stems,mix24,overlap


def check_native_xml(receiver):
    root=ET.parse(project).getroot();profile=root.find("profile")
    require(profile is not None,"Native project lacks profile")
    pa=profile.attrib;fps=Fraction(int(pa["frame_rate_num"]),int(pa["frame_rate_den"]))
    (evidence/"native-profile.json").write_text(json.dumps(pa,indent=2))
    require(0<fps<=120 and 0<int(pa["width"])<=1920 and 0<int(pa["height"])<=1080,"Native profile outside bounded diagnostic render")
    targets={(package/o["path"]).resolve():"proxy"+str(i+1) for i,o in enumerate(receiver["occurrences"])}
    targets.update({(package/s["path"]).resolve():"stem-"+s["trackId"] for s in receiver["audio"]["stems"]})
    base=Path(root.get("root",project.parent));refs={}
    for n in root:
        if n.tag not in ("producer","chain"):continue
        q=n.find("./property[@name='resource']")
        if q is None or not q.text:continue
        value=q.text;path=Path(unquote(urlparse(value).path)) if value.startswith("file:") else Path(value)
        path=(base/path if not path.is_absolute() else path).resolve()
        if path in targets:
            require(path.is_file(),"Native linked media missing")
            refs[n.attrib["id"]]=targets[path]
    playlists={}
    for pl in root.findall("playlist"):
        cursor=0;rows=[]
        for ch in pl:
            if ch.tag=="blank":cursor+=frame_number(ch.attrib.get("length"),fps)
            elif ch.tag=="entry" and "in" in ch.attrib and "out" in ch.attrib:
                start=frame_number(ch.attrib["in"],fps);length=frame_number(ch.attrib["out"],fps)-start+1
                rows.append({"asset":refs.get(ch.attrib.get("producer")),"at_frame":cursor,"source_in_frame":start,"length_frames":length})
                cursor+=length
        playlists[pl.attrib.get("id")]=rows
    named={}
    for t in root.findall("tractor"):
        n=t.find("./property[@name='kdenlive:track_name']")
        if n is None or not n.text:continue
        track=n.text
        rows=[e for tr in t.findall("track") for e in playlists.get(tr.get("producer"),[])]
        p=t.find("./property[@name='kdenlive:audio_track']")
        require(track not in named,"Duplicate native named track "+track)
        named[track]={"tractor":t.attrib["id"],"audio_track":p.text=="1" if p is not None else False,
                      "tracks":[x.attrib for x in t.findall("track")],"entries":rows}
    expected={"V1":[{"asset":"proxy"+str(i+1),"at_frame":o["timelineStartFrame"],"source_in_frame":0,"length_frames":o["frameCount"]}
                     for i,o in enumerate(receiver["occurrences"])],
              "A1":[{"asset":"stem-A1","at_frame":0,"source_in_frame":0,"length_frames":64}],
              "A2":[{"asset":"stem-A2","at_frame":0,"source_in_frame":0,"length_frames":64}]}
    exact_names=set(named)==set(expected)
    matches=exact_names and all(named[k]["entries"]==rows and named[k]["audio_track"]==(k!="V1") for k,rows in expected.items())
    separate=(matches and len({named[k]["tractor"] for k in expected})==3 and
             set(refs.values())==set(targets.values()))
    data={"profile":pa,"profile_exact":fps==30 and int(pa["width"])==1280 and int(pa["height"])==720,
          "resources":refs,"playlists":playlists,"named_tracks":named,"all_native_track_ranges_exact":matches,
          "distinct_native_picture_and_two_audio_tracks":separate,"native_track_mute_save_reopen":"not-tested"}
    (evidence/"native-playlists.json").write_text(json.dumps(data,indent=2))
    require("V1" in named and named["V1"]["entries"],"Native video track missing")
    require(all(0<=e["at_frame"] and 0<e["length_frames"] and e["at_frame"]+e["length_frames"]<=min(480,6*fps)
                for t in named.values() for e in t["entries"]),"Native edit exceeds diagnostic render budget")
    return data


def infer_source_offsets(track,recovered,expected,source_pcm):
    """Synthetic analysis of the full mixed PCM minus the other verified input
    stem, not a separate native mute/solo render. Unique PRBS source window
    and exact entire span bytes verify the original source offsets.
    """
    _,right=unpack_pcm(recovered)
    seq=bytes(int(v>0) for v in right);res=[]
    for p in [x for x in expected["spans"] if x["trackId"]==track]:
        n=p["end"]-p["start"];offset=min(256,(n-256)//2)
        pattern=seq[p["start"]+offset:p["start"]+offset+256]
        _,src_right=unpack_pcm(source_pcm[p["assetId"]]);src=bytes(int(v>0) for v in src_right)
        ix=src.find(pattern);unique=ix>=0 and src.find(pattern,ix+1)<0
        mapped=ix-offset if unique else None
        actual=recovered[p["start"]*4:p["end"]*4]
        original=source_pcm[p["assetId"]][p["source"]*4:(p["source"]+n)*4]
        res.append({**p,"original_source_in_sample_inferred":mapped,"unique_256_sign_match":unique,
                    "entire_span_pcm_exact":actual==original,"at_expected_source":mapped==p["source"]})
    return res


def analyze_render(expected,source_pcm,stems,mix24):
    raw=probe(rendered);(evidence/"render-probe.json").write_text(json.dumps(raw,indent=2))
    videos=[s for s in raw["streams"] if s["codec_type"]=="video"]
    audios=[s for s in raw["streams"] if s["codec_type"]=="audio"]
    ids,bad=decode_ids(rendered) if videos else ([],[])
    (evidence/"render-frame-ids.json").write_text(json.dumps({"expected":expected["pictureIds"],"actual":ids,"malformed_cells":bad},indent=2))
    picture_exact=(len(videos)==1 and videos[0]["codec_name"]=="utvideo" and videos[0]["avg_frame_rate"]=="30/1" and
             videos[0]["width"]==1280 and videos[0]["height"]==720 and int(videos[0]["nb_read_frames"])==64 and ids==expected["pictureIds"] and not bad)
    pcm24=(len(audios)==1 and audios[0]["codec_name"]=="pcm_s24le" and audios[0]["sample_rate"]=="48000" and
          audios[0]["channels"]==2 and audios[0].get("channel_layout") in (None,"unknown","stereo") and int(audios[0].get("bits_per_sample",0))==24)
    data={"video_exact":picture_exact,"actual_pcm_s24le_48k_two_channels":pcm24,"audio_streams":audios,"render_sha256":filesha(rendered)}
    if pcm24:
        actual=command("ffmpeg","-v","error","-i",rendered,"-map","0:a:0","-c:a","pcm_s24le","-f","s24le","-")
        (evidence/"actual-mix.s24le").write_bytes(actual)
        require(len(actual)%6==0,"Partial PCM24 stereo sample")
        frames=json.loads(command("ffprobe","-v","error","-select_streams","a:0","-show_frames","-show_entries",
                     "frame=pts,pts_time,pkt_duration,pkt_duration_time,nb_samples,sample_fmt,channels,channel_layout","-of","json",rendered))
        packets=json.loads(command("ffprobe","-v","error","-select_streams","a:0","-show_packets","-show_entries",
                     "packet=pts,pts_time,duration,duration_time,size,side_data_list","-of","json",rendered))
        (evidence/"actual-audio-frames.json").write_text(json.dumps(frames,indent=2))
        (evidence/"actual-audio-packets.json").write_text(json.dumps(packets,indent=2))
        sizes=[int(s["nb_samples"]) for s in frames["frames"]]
        exact_grid=not any(actual[::3])
        data.update(actual_pcm24_sha256=sha(actual),expected_pcm24_sha256=sha(mix24),
             actual_samples_per_channel=len(actual)//6,expected_samples_per_channel=102400,
             decoded_frame_sample_counts=sizes,decoded_sample_sum=sum(sizes),audio_packet_count=len(packets["packets"]),
             complete_untrimmed_native_mix_byte_exact=actual==mix24,
             extra_tail_samples=(len(actual)-len(mix24))//6,
             extra_tail_all_zero=len(actual)>=len(mix24) and not any(actual[len(mix24):]),
             exact_s16_grid_for_integer_fixture=exact_grid)
        if exact_grid and len(actual)==len(mix24):
            actual16=b"".join(actual[i+1:i+3] for i in range(0,len(actual),3))
            (evidence/"actual-mix.exact-s16le").write_bytes(actual16)
            a=pcm_array(actual16);contributions={}
            for track,other in (("A1","A2"),("A2","A1")):
                # Conditional synthetic subtraction with the independently
                # verified other input, not a native track mute experiment.
                vals=[x-y for x,y in zip(a,pcm_array(stems[other]))]
                if not all(-32768<=x<=32767 for x in vals):
                    contributions[track]={"recovered_track_in_range":False};continue
                recovered=raw_s16(vals)
                (evidence/("inferred-"+track+".s16le")).write_bytes(recovered)
                contributions[track]={"recovered_track_equals_verified_input":recovered==stems[track],
                      "recovered_track_pcm_sha256":sha(recovered),
                      "source_matches":infer_source_offsets(track,recovered,expected,source_pcm)}
            data["synthetic_inferred_contributions_not_native_mute"]=contributions
    (evidence/"decoded-result.json").write_text(json.dumps(data,indent=2))
    return data


def run_case(name):
    global evidence,package,project,rendered,config,stage,process
    evidence=outer/name;package=evidence/"package"
    project=evidence/"received.kdenlive";rendered=evidence/"received.mkv"
    config="receiver-"+name+"-kdenliverc";before_original=before_receiver=None
    result={"case":name,"status":"started","native_saved":False,"native_reopened":False,"contract_pass":False,
            "native_track_mute_save_reopen":"not-tested","clip_level_editability":"not-supported"}
    stage="independent original/stem provenance and exact f32 sources"
    try:
        before_original=directory_hashes(package/"original");before_receiver=directory_hashes(package)
        original=json.loads((package/"original/manifest.json").read_text())
        receiver=json.loads((package/"manifest.json").read_text())
        expected=json.loads((evidence/"expected.json").read_text())
        source_pcm,stems,mix24,overlap=fixture(expected,original,receiver)
        result["source_and_separate_actual_stems_exact"]=True
        result["actual_product_av_schema"]="aivora-kdenlive-exact-av-stems-v1"
        result["actual_v2_video_proxy_presentation_exact"]=True
        result["original_actual_full_float_mix_exact"]=True
        result["actual_overlap_samples"]=overlap
        checkpoint(result)
        import_save_reopen(result)
        stage="native saved and reopened independent track XML"
        native=check_native_xml(receiver)
        result.update({k:native[k] for k in ("profile_exact","all_native_track_ranges_exact","distinct_native_picture_and_two_audio_tracks")})
        checkpoint(result)
        stage="actual native Ut Video PCM24 render after reopen"
        with (evidence/"native-render.log").open("wb") as log:
            status=subprocess.run([str(appimage),"--no-welcome","--config",config,"--render","--render-preset",PRESET,
                                   str(project),str(rendered)],stdout=log,stderr=subprocess.STDOUT,timeout=180)
        result["native_render_exit"]=status.returncode
        result["preset_fallback"]=bool(re.search(rb"profile not found:|Returning default h264 profile|Returning random profile",
                                                      (evidence/"native-render.log").read_bytes(),re.I))
        require(status.returncode==0 and rendered.is_file(),"Native render did not complete")
        stage="untrimmed native picture and mixed PCM24"
        data=analyze_render(expected,source_pcm,stems,mix24)
        result.update({k:data.get(k) for k in ("video_exact","actual_pcm_s24le_48k_two_channels","actual_pcm24_sha256","expected_pcm24_sha256",
                     "actual_samples_per_channel","expected_samples_per_channel","decoded_sample_sum","complete_untrimmed_native_mix_byte_exact",
                     "extra_tail_samples","exact_s16_grid_for_integer_fixture","synthetic_inferred_contributions_not_native_mute","render_sha256")})
        result["original_package_unchanged"]=directory_hashes(package/"original")==before_original
        result["receiver_package_unchanged"]=directory_hashes(package)==before_receiver
        result["native_project_unchanged_after_render"]=filesha(project)==result["native_project_sha256_after_reopen"]
        inferred=data.get("synthetic_inferred_contributions_not_native_mute",{})
        source_exact=(set(inferred)=={"A1","A2"} and all(v.get("recovered_track_equals_verified_input") and
                     all(p["entire_span_pcm_exact"] and p["unique_256_sign_match"] and p["at_expected_source"] for p in v["source_matches"]) for v in inferred.values()))
        result["synthetic_source_offsets_exact"]=source_exact
        result["contract_pass"]=(not result["preset_fallback"] and
          all(result.get(k) is True for k in ("source_and_separate_actual_stems_exact","actual_v2_video_proxy_presentation_exact","original_actual_full_float_mix_exact",
            "native_saved","native_reopened","profile_exact","all_native_track_ranges_exact","distinct_native_picture_and_two_audio_tracks",
            "video_exact","actual_pcm_s24le_48k_two_channels","complete_untrimmed_native_mix_byte_exact","exact_s16_grid_for_integer_fixture",
            "synthetic_source_offsets_exact","original_package_unchanged","receiver_package_unchanged","native_project_unchanged_after_render")) and
            result["actual_samples_per_channel"]==result["decoded_sample_sum"]==102400 and result["extra_tail_samples"]==0)
        result["status"]="passed" if result["contract_pass"] else "measured-contract-mismatch"
        checkpoint(result)
    except BaseException as err:
        result.update(status="failed",stage=stage,error=str(err))
        if before_original is not None:result["original_package_unchanged"]=directory_hashes(package/"original")==before_original
        if before_receiver is not None:result["receiver_package_unchanged"]=directory_hashes(package)==before_receiver
        checkpoint(result);traceback.print_exc();diagnostics()
    finally:
        if process is not None and process.poll() is None:
            process.terminate()
            try:process.wait(timeout=10)
            except subprocess.TimeoutExpired:process.kill();process.wait(timeout=10)
        process=None
    return result
version=subprocess.run([str(appimage),"--version"],capture_output=True,text=True,timeout=40)
(outer/"version.log").write_text(version.stdout+version.stderr)
require(version.returncode==0 and "26.12.0" in version.stdout+version.stderr,"Unexpected native receiver version")
results=[run_case("A-aligned-overlap"),run_case("B-off-frame-overlap")]
(outer/"summary.json").write_text(json.dumps(results,indent=2))
sys.exit(0 if all(r["contract_pass"] for r in results) else 1)
