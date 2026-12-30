#!/usr/bin/env python3
"""F11 actual original OTIO receiver A/B: frame-grid and sample-grid audio.
Never write or reinterpret an OTIO file, never build an MLT file on behalf
of the receiving client. The exact pinned Kdenlive 26.12 UI imports it, saves,
then reopens and losslessly renders FFV1+FLAC. Both cases retain source evidence.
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
from urllib.parse import unquote, urlparse
import xml.etree.ElementTree as ET
import pyatspi

appimage = Path(sys.argv[1]).resolve(strict=True)
outer = Path(sys.argv[2]).resolve(strict=True)
evidence = package = project = rendered = None
stage = "initialization"
process = None
config = "receiver-kdenliverc"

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


def native_xml(manifest,expected):
    root=ET.parse(project).getroot()
    profile=root.find("profile")
    require(profile is not None,"Native XML lacks project profile")
    pa=profile.attrib
    fps=Fraction(int(pa["frame_rate_num"]),int(pa["frame_rate_den"]))
    (evidence/"native-profile.json").write_text(json.dumps(pa,indent=2))
    require(0<fps<=120,"Native project frame rate outside safe diagnostic bounds: "+str(fps))
    targets={(package/m["path"]).resolve():m["assetId"] for m in manifest["media"]}
    base=Path(root.get("root",project.parent))
    refs={}
    for n in root:
        if n.tag not in ("producer","chain"):
            continue
        p=n.find("./property[@name='resource']")
        if p is None or not p.text:
            continue
        value=p.text
        path=Path(unquote(urlparse(value).path)) if value.startswith("file:") else Path(value)
        path=(base/path if not path.is_absolute() else path).resolve()
        if path in targets:
            require(path.is_file(),"Native package link is missing: "+str(path))
            refs[n.attrib["id"]]=targets[path]
    rows=[]
    for playlist in root.findall("playlist"):
        cursor=0;entries=[]
        for child in playlist:
            if child.tag=="blank":
                cursor+=frame_number(child.attrib.get("length"),fps)
            elif child.tag=="entry" and "in" in child.attrib and "out" in child.attrib:
                start=frame_number(child.attrib.get("in"),fps)
                length=frame_number(child.attrib.get("out"),fps)-start+1
                entries.append({"asset":refs.get(child.attrib.get("producer")),"at_frame":cursor,
                                "source_in_frame":start,"length_frames":length})
                cursor+=length
        if entries:
            rows.append({"id":playlist.attrib.get("id"),"entries":entries})
    cut_rows=[r for r in rows if r["id"]!="main_bin"]
    video=[e for r in cut_rows for e in r["entries"] if e["asset"]=="v"]
    audio=sorted([e for r in cut_rows for e in r["entries"] if e["asset"] in ("a","b")],
                 key=lambda x:x["at_frame"])
    def smp(frame):
        f=frame*48000/fps
        return int(f) if f.denominator==1 else str(f)
    actual_audio=[{"assetId":e["asset"],"start":smp(e["at_frame"]),
      "end":smp(e["at_frame"]+e["length_frames"]),"source":smp(e["source_in_frame"])}
      for e in audio]
    data={"profile":pa,"resources":refs,"playlists":rows,"audio_sample_ranges":actual_audio,
          "expected_audio_sample_ranges":expected["spans"],"audio_xml_exact":actual_audio==expected["spans"],
          "video_xml_exact":video==[{"asset":"v","at_frame":0,"source_in_frame":0,"length_frames":64}],
          "profile_exact":fps==30 and int(pa["width"])==1280 and int(pa["height"])==720}
    (evidence/"native-playlists.json").write_text(json.dumps(data,indent=2))
    # No runaway render if an importer creates an extreme/custom profile or
    # invalid timeline. The saved XML remains the actual failure evidence.
    require(video and all(e["length_frames"]>0 for e in video),"Native video timeline missing")
    require(0<int(pa["width"])<=1920 and 0<int(pa["height"])<=1080,"Native profile exceeds diagnostic dimensions")
    require(all(0<=e["at_frame"] and 0<e["length_frames"] and
                e["at_frame"]+e["length_frames"]<=min(480,6*fps)
                for r in cut_rows for e in r["entries"]),"Native timeline outside bounded 6-second render budget")
    return data


def source_fixture(manifest,expected):
    source_pcm={}
    for e in manifest["media"]:
        p=package/e["path"]
        require(p.is_file() and sha(p.read_bytes())==e["sha256"],"Source package media hash changed")
        raw=probe(p)
        (evidence/("source-"+e["assetId"]+"-probe.json")).write_text(json.dumps(raw,indent=2))
        if e["assetId"]=="v":
            ids,bad=decode_ids(p)
            require(ids==list(range(64)) and not bad,"Source video frame identity invalid")
            continue
        a=next(s for s in raw["streams"] if s["codec_type"]=="audio")
        require(a["codec_name"]=="pcm_s16le" and a["sample_rate"]=="48000" and a["channels"]==2,"Source PCM contract invalid")
        pcm=read_pcm(p)
        require(len(pcm)==expected["sourceSamples"]*4 and sha(pcm)==expected["sourcePcmSha256"][e["assetId"]],"Source PCM identity invalid")
        source_pcm[e["assetId"]]=pcm
    require(set(source_pcm)=={"a","b"},"Missing audio sources")
    canonical=(evidence/"expected.pcm").read_bytes()
    rebuild=bytearray(expected["totalSamples"]*4)
    for e in expected["spans"]:
        count=e["end"]-e["start"]
        rebuild[e["start"]*4:e["end"]*4]=source_pcm[e["assetId"]][e["source"]*4:(e["source"]+count)*4]
    require(bytes(rebuild)==canonical and sha(canonical)==expected["expectedPcmSha256"],"Expected PCM does not match exact source intervals")
    return source_pcm,canonical


def runs(left):
    def kind(v):
        return "a" if v>512 else "b" if v< -512 else "silence"
    result=[]
    if not left:return result
    start=0;prev=kind(left[0])
    for i in range(1,len(left)):
        curr=kind(left[i])
        if curr!=prev:
            result.append({"asset":prev,"start":start,"end":i})
            start=i;prev=curr
    result.append({"asset":prev,"start":start,"end":len(left)})
    return result


def measure_pcm(actual,canonical,source_pcm,expected):
    left,right=unpack_pcm(actual)
    exp_left,exp_right=unpack_pcm(canonical)
    actual_runs=runs(left);expected_runs=runs(exp_left)
    src_sign={k:bytes(int(v>0) for v in unpack_pcm(raw)[1]) for k,raw in source_pcm.items()}
    sign=bytes(int(v>0) for v in right)
    matches=[]
    for row in actual_runs:
        count=row["end"]-row["start"];kind=row["asset"]
        if kind not in src_sign or count<256:
            continue
        # The distinctive right-channel sample identity is independent of
        # absolute mixer gain. A full 256-bit exact unique match identifies
        # source offset; verify the entire run thereafter, not only a marker.
        offset=min(256,(count-256)//2)
        pattern=sign[row["start"]+offset:row["start"]+offset+256]
        source=src_sign[kind]
        found=source.find(pattern)
        unique_match=found>=0 and source.find(pattern,found+1)<0
        inferred=found-offset if unique_match else None
        mismatches=None
        if inferred is not None and 0<=inferred and inferred+count<=len(source):
            mismatches=sum(a!=b for a,b in zip(sign[row["start"]:row["end"]],source[inferred:inferred+count]))
        matches.append({**row,"source_in_sample_inferred":inferred,"unique_256_sign_match":unique_match,
                        "entire_run_sign_mismatches":mismatches})
    actual_expected_source=[{"asset":p["assetId"],"start":p["start"],"end":p["end"],"source_in_sample_inferred":p["source"]}
                            for p in expected["spans"]]
    observed_source=[{k:m[k] for k in ("asset","start","end","source_in_sample_inferred")} for m in matches]
    timing=(actual_runs==expected_runs and observed_source==actual_expected_source and
            all(m["entire_run_sign_mismatches"]==0 for m in matches))
    def diff(a,b):
        matched=min(len(a),len(b))
        return {"different_samples":sum(a[i]!=b[i] for i in range(matched))+abs(len(a)-len(b)),
          "max_absolute_delta_common":max((abs(a[i]-b[i]) for i in range(matched)),default=0)}
    return {"actual_samples_per_channel":len(left),"expected_samples_per_channel":len(exp_left),
       "expected_pcm_sha256":sha(canonical),"actual_pcm_s16le_sha256":sha(actual),"pcm_byte_exact":actual==canonical,
       "left_pcm_diff":diff(left,exp_left),"right_pcm_diff":diff(right,exp_right),
       "sample_timing_and_source_exact":timing,"expected_runs":expected_runs,
       "actual_run_count":len(actual_runs),"actual_runs":actual_runs[:128],
       "actual_source_run_count":len(matches),"actual_source_matches":matches[:128]}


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


def analyze_render(expected,source_pcm,canonical):
    raw=probe(rendered)
    (evidence/"render-probe.json").write_text(json.dumps(raw,indent=2))
    videos=[s for s in raw["streams"] if s["codec_type"]=="video"]
    audios=[s for s in raw["streams"] if s["codec_type"]=="audio"]
    ids,bad=decode_ids(rendered) if videos else ([],[])
    (evidence/"render-frame-ids.json").write_text(json.dumps({"expected":list(range(64)),"actual":ids,"malformed_cells":bad},indent=2))
    video_exact=(len(videos)==1 and videos[0]["codec_name"]=="ffv1" and
       videos[0]["avg_frame_rate"]=="30/1" and videos[0]["width"]==1280 and videos[0]["height"]==720 and
       int(videos[0]["nb_read_frames"])==64 and ids==list(range(64)) and not bad)
    # Never treat AAC transcoding, resampling, unknown channel layout or
    # discarded audio as sample-exact confirmation.
    lossless=(len(audios)==1 and audios[0]["codec_name"]=="flac" and audios[0]["sample_rate"]=="48000" and
              audios[0]["channels"]==2 and audios[0].get("channel_layout")=="stereo")
    data={"video_exact":video_exact,"lossless_48k_stereo":lossless,
          "render_sha256":sha(rendered.read_bytes()),"audio_streams":audios}
    if lossless:
        actual=read_pcm(rendered)
        (evidence/"actual.pcm").write_bytes(actual)
        data.update(measure_pcm(actual,canonical,source_pcm,expected))
    (evidence/"decoded-result.json").write_text(json.dumps(data,indent=2))
    return data


def run_case(name):
    global evidence,package,project,rendered,config,stage,process
    evidence=outer/name
    package=evidence/"package"
    project=evidence/"received.kdenlive";rendered=evidence/"received.mkv"
    config="receiver-"+name+"-kdenliverc"
    result={"case":name,"status":"started","native_saved":False,"native_reopened":False,"contract_pass":False}
    stage="source fixture provenance"
    before=None
    try:
        before=hashes()
        meta=json.loads((package/"manifest.json").read_text())
        expected=json.loads((evidence/"expected.json").read_text())
        require(meta["schema"]=="aivora-otio-handoff-v1" and before["timeline.otio"]==meta["timelineSha256"],"Not verified original standard OTIO")
        otio=json.loads((package/"timeline.otio").read_text())
        track=next(t for t in otio["tracks"]["children"] if t["kind"]=="Audio")
        ranges=[{"schema":n["OTIO_SCHEMA"],"range":n["source_range"],"metadata":n["metadata"]} for n in track["children"]]
        (evidence/"original-otio-audio-ranges.json").write_text(json.dumps(ranges,indent=2,ensure_ascii=False))
        source_pcm,canonical=source_fixture(meta,expected)
        result["original_package_sha256"]=before
        result["source_fixture_exact"]=True;checkpoint(result)
        import_save_reopen(result)
        stage="native saved/reopened XML sample ranges"
        native=native_xml(meta,expected)
        result.update({k:native[k] for k in ("profile_exact","video_xml_exact","audio_xml_exact")})
        checkpoint(result)
        stage="actual native FFV1/FLAC render after reopen"
        with (evidence/"native-render.log").open("wb") as log:
            completed=subprocess.run([str(appimage),"--no-welcome","--config",config,
                "--render","--render-preset","FFV1",str(project),str(rendered)],stdout=log,stderr=subprocess.STDOUT,timeout=180)
        require(completed.returncode==0 and rendered.is_file(),"Native lossless render failed: "+str(completed.returncode))
        stage="decoded original picture and exact PCM comparison"
        decoded=analyze_render(expected,source_pcm,canonical)
        result.update({k:decoded.get(k) for k in ("video_exact","lossless_48k_stereo","pcm_byte_exact","sample_timing_and_source_exact",
            "actual_samples_per_channel","actual_pcm_s16le_sha256","expected_pcm_sha256","render_sha256","expected_runs","actual_runs","actual_source_matches")})
        result["package_unchanged"]=hashes()==before
        result["contract_pass"]=all(result.get(x) is True for x in ("profile_exact","video_xml_exact","audio_xml_exact",
            "video_exact","lossless_48k_stereo","pcm_byte_exact","sample_timing_and_source_exact","package_unchanged"))
        result["status"]="passed" if result["contract_pass"] else "measured-contract-mismatch"
        checkpoint(result)
    except BaseException as error:
        result.update(status="failed",stage=stage,error=str(error))
        if before is not None:
            result["package_unchanged"]=hashes()==before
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
require(version.returncode==0 and "26.12.0" in version.stdout+version.stderr,"Unexpected actual receiver version")
results=[run_case("A-aligned"),run_case("B-sample-exact-off-frame")]
(outer/"summary.json").write_text(json.dumps(results,indent=2))
# A diagnostic failure remains a real receiver mismatch, not a green
# compatibility assertion merely because the evidence ZIP uploaded.
sys.exit(0 if all(r["contract_pass"] for r in results) else 1)
