#!/usr/bin/env python3
"""F11 receiver edit diagnostic only.
Reopen a SHA-pinned real prior native project and operate only its cloned
document using real accessible Kdenlive MixerWidget mute actions.
No XML editing/fabricated edits, no regenerated OTIO, no coordinate guesses.
"""
import hashlib,json,re,subprocess,sys,time,traceback,shutil,struct,math
from pathlib import Path
from fractions import Fraction
from urllib.parse import unquote,urlparse
import xml.etree.ElementTree as ET
import pyatspi

appimage=Path(sys.argv[1]).resolve(strict=True)
baseline=Path(sys.argv[2]).resolve(strict=True)
evidence=Path(sys.argv[3]).resolve(strict=True)
package=evidence/"package"
project=evidence/"edit-test.kdenlive"
stage="preserve and verify baseline"
process=None
config="f11-track-edit-kdenliverc"
PRESET="Ut Video (utvideo+pcm_s24le)"
SOURCE_RUN=52828050332
SOURCE_REVISION="93b76d0c0abc1a20d3d02e48f281d5c1fc54cfee"
ORIGINAL_PROJECT_SHA="7148b738333b74fcf4747cb83cd15452b01ba771d3d9ff50f2fa154a18b1dd9c"
SOURCE_FILES={
 "received.kdenlive":ORIGINAL_PROJECT_SHA,
 "expected.json":"9ebb390ecb8e9370ad5793bd840dd932c30d9001680fc7c4a4903cc730743c42",
 "result.json":"b77ae4199b6368a07985a516e92b6d7036498b3532903ec959535dd68936e35d",
 "expected-A1.f32le":"223634278daeeb3ae9fc0f4da6a0604eaf9c8287b70fc04ef9433d7b1cb25aba",
 "expected-A2.f32le":"9a3535153200bb15a5e3bca6df9338ead9bceaad362c95f6c1341dc62fe0b6b5",
 "expected-mix.f32le":"91010dee05f6a8aa57edacfc4f28684d77ff871e895d753fc296fff8f42fb9d8",
 "actual-original-master.f32le":"91010dee05f6a8aa57edacfc4f28684d77ff871e895d753fc296fff8f42fb9d8",
 "actual-mix.s24le":"b89186d324fd7f468beec7cc0197b36ec48ba4c33377ace4c4c1c324900b8f63"
}
SOURCE_PACKAGE={
  "manifest.json": "f52d48d1426b7553a7b9310ea827e009278d3220313606ffee158e90ed9fef4d",
  "original/manifest.json": "a017ddeae0c912635b29fc1e6660511f0bf0a04e1f5b7e208f0bbfc037fbeb03",
  "original/media/0e1a101910b5a40e2aaf6679f133a337bb6c2c4f9a8c98a14e244df969f4eb0b.media": "0e1a101910b5a40e2aaf6679f133a337bb6c2c4f9a8c98a14e244df969f4eb0b",
  "original/media/ab6e58e0f7c48d0b9ba4aeebb93ab75256c3ae0a24815c9b5e880ed0245e6775.media": "ab6e58e0f7c48d0b9ba4aeebb93ab75256c3ae0a24815c9b5e880ed0245e6775",
  "original/media/b8a7cc54cb6ed7c3c53ee4f65aeaa2c37a063a5264af38d54d8532141b8df0b7.media": "b8a7cc54cb6ed7c3c53ee4f65aeaa2c37a063a5264af38d54d8532141b8df0b7",
  "proxies/000001.mp4": "9688fa6f9bc58379aa746d5fda30ad3c10bee09e8b5f93d610400c29f093a25e",
  "original/timeline.otio": "754183a332cfa4d41be12e5215eaf81f841ba0bfb70422c9708736566eb6e071",
  "proxies/000002.mp4": "eebb1c0c061958f109d6de02c36863e251319697e99360af57ada90a80b9ac45",
  "proxies/000003.mp4": "cad972f265bed3a9f1f9d5dc498245bbc4cd809a8585a4ae6c86e64400c5d60e",
  "stems/000001.wav": "ed10fab0a96734ab0d49224ca0601b26a9498ef0c0fe7f3d5a027ca54be28592",
  "stems/000002.wav": "7e1153014d6fa78b32ab0b98ec7d0176c26d250b2848c18297ddbf7ce66ccb74",
  "timeline.otio": "f7b445755b4387ecda5a6bf275822bcc1600a308ab520e9474ec247005b57af5"
}
MIXER_LABELS={"A1":"A1 - A1","A2":"A2 - A2","Master":"Master"}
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



def filesha(path):
    return sha(path.read_bytes())


def directory_hashes(root):
    return {str(p.relative_to(root)):filesha(p) for p in root.rglob("*") if p.is_file()}



def check_native_xml(receiver,step,muted):
    root=ET.parse(project).getroot();profile=root.find("profile")
    require(profile is not None,"Native project lacks profile")
    pa=profile.attrib;fps=Fraction(int(pa["frame_rate_num"]),int(pa["frame_rate_den"]))
    (evidence/(step+"-native-profile.json")).write_text(json.dumps(pa,indent=2))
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
    hides={k:[x.get("hide") for x in v["tracks"]] for k,v in named.items()}
    expected_hides={"V1":["audio","audio"],"A1":["both","both"] if muted else ["video","video"],"A2":["video","video"]}
    hide_exact=hides==expected_hides
    data={"mute_serialization_exact":hide_exact,"expected_hides":expected_hides,"actual_hides":hides,"profile":pa,"profile_exact":fps==30 and int(pa["width"])==1280 and int(pa["height"])==720,
          "resources":refs,"playlists":playlists,"named_tracks":named,"all_native_track_ranges_exact":matches,
          "distinct_native_picture_and_two_audio_tracks":separate,"native_track_mute_save_reopen":"not-tested"}
    (evidence/(step+"-native-playlists.json")).write_text(json.dumps(data,indent=2))
    require("V1" in named and named["V1"]["entries"],"Native video track missing")
    require(all(0<=e["at_frame"] and 0<e["length_frames"] and e["at_frame"]+e["length_frames"]<=min(480,6*fps)
                for t in named.values() for e in t["entries"]),"Native edit exceeds diagnostic render budget")
    require(data["profile_exact"] and matches and separate and hide_exact,
            "Native project picture/audio placement or scoped mute serialization differs")
    return data




def preserve_baseline():
    source=baseline/"B-off-frame-overlap"
    require((baseline/"revision.txt").read_text().strip()==SOURCE_REVISION,"Wrong source-run revision")
    require(directory_hashes(source/"package")==SOURCE_PACKAGE,"Pinned source package byte inventory differs")
    for n,d in SOURCE_FILES.items():
        require(filesha(source/n)==d,"Pinned source evidence differs: "+n)
    prior=json.loads((source/"result.json").read_text())
    require(prior["contract_pass"] and prior["native_project_sha256_after_reopen"]==ORIGINAL_PROJECT_SHA,
            "Prior actual native project not the pinned passing evidence")
    shutil.copytree(source/"package",package)
    shutil.copy2(source/"received.kdenlive",evidence/"received-original.kdenlive")
    shutil.copy2(source/"received.kdenlive",project)
    for n in SOURCE_FILES:
        if n=="received.kdenlive":continue
        dest=evidence/("source-"+n if n=="result.json" else n)
        shutil.copy2(source/n,dest)
    require(filesha(project)==filesha(evidence/"received-original.kdenlive")==ORIGINAL_PROJECT_SHA,
            "Editable clone must initially be identical to the untouched native project")
    require(directory_hashes(package)==SOURCE_PACKAGE,"Copied receiver package changed")
    expected=json.loads((evidence/"expected.json").read_text())
    receiver=json.loads((package/"manifest.json").read_text())
    require(receiver["schema"]=="aivora-kdenlive-exact-av-stems-v2" and expected["nativePcm24MaxAbsErrorLSB"]==2
            and expected["totalSamples"]==102400 and expected["frames"]==64,"Wrong source contract")
    require(len(expected["pictureIds"])==64 and len(receiver["audio"]["stems"])==2,"Wrong receiver fixture")
    for track,stem in zip(("A1","A2"),receiver["audio"]["stems"]):
        require(stem["trackId"]==track,"Wrong source stem identity")
        raw=command("ffmpeg","-v","error","-i",package/stem["path"],"-map","0:a:0","-c:a","pcm_f32le","-f","f32le","-")
        require(len(raw)==102400*8 and raw==(evidence/("expected-"+track+".f32le")).read_bytes() and
                sha(raw)==stem["decoded"]["orderedPcmF32Sha256"],"Pinned independently decoded source stem differs")
    a=(evidence/"expected-A1.f32le").read_bytes();b=(evidence/"expected-A2.f32le").read_bytes()
    mix=(evidence/"expected-mix.f32le").read_bytes()
    require(len(a)==len(b)==len(mix)==819200 and any(a),"Missing nonzero muted voice")
    summed=b"".join(struct.pack("<f",x[0]+y[0]) for x,y in zip(struct.iter_unpack("<f",a),struct.iter_unpack("<f",b)))
    require(summed==mix==(evidence/"actual-original-master.f32le").read_bytes() and mix!=b,
            "Pinned original master is not the actual sum of independent stems")
    check_native_xml(receiver,"baseline",False)
    return source,expected,receiver

def ancestry(node):
    for depth in range(10):
        if node is None:break
        yield depth,node
        node=node.parent

def action_info(node):
    a=node.queryAction()
    return [a.getName(i) for i in range(a.nActions)]

def get_scope(root,track):
    """Direct Qt MixerWidget container, not QML timeline, never screen geometry.
    Exact v26.12.0 MixerWidget creates KSqueezedTextLabel and KDualAction
    QToolButton in the same QWidget. Only accept one mixer label and its
    unique action button in the smallest observed ancestor.
    """
    name=MIXER_LABELS[track]
    nodes=visible(root,lambda n:n.getRoleName()=="label" and (n.name or "").strip()==name)
    if len(nodes)!=1:return None
    for depth,scope in ancestry(nodes[0].parent):
        names=[(n.name or "").strip() for n in visible(scope,lambda n:n.getRoleName()=="label"
                                                                          and (n.name or "").strip() in MIXER_LABELS.values())]
        if names!=[name]:
            if len(names)>1:return None
            continue
        buttons=visible(scope,lambda n:n.getRoleName()=="push button" and label(n) in ("mute track","unmute track")
                    and state(n,pyatspi.STATE_ENABLED))
        if len(buttons)!=1:continue
        volume=visible(scope,lambda n:n.getRoleName() in ("slider","spin button"))
        if not any(n.getRoleName()=="slider" for n in volume) or not any(n.getRoleName()=="spin button" for n in volume):
            continue
        target=buttons[0];actions=action_info(target)
        direct=[i for i,v in enumerate(actions) if v.casefold() in ("click","press")]
        if len(direct)!=1:return None
        return {"scope":scope,"control":target,"actionIndex":direct[0],
                "info":{"track":track,"label":name,"ancestor_depth":depth+1,"ancestor_role":scope.getRoleName(),
                        "action_label":target.name,"available_actions":actions,
                        "volume_controls":[{"role":n.getRoleName(),"name":n.name or "",
                                            "enabled":state(n,pyatspi.STATE_ENABLED)} for n in volume]}}
    return None

def mixer_state():
    root=app()
    if root is None:return None
    reject_native_errors(root)
    all_scopes={t:get_scope(root,t) for t in MIXER_LABELS}
    if any(x is None for x in all_scopes.values()):return None
    return all_scopes

def expected_state(muted):
    scopes=mixer_state()
    if scopes is None:return None
    for t,s in scopes.items():
        want=t=="A1" and muted
        data=s["info"]
        if data["action_label"].casefold()!=("unmute track" if want else "mute track"):return None
        if any(x["enabled"]==want for x in data["volume_controls"]):return None
    return scopes

def read_ui(muted,step):
    scopes=wait("unique actual Audio Mixer A1/A2/Master states "+step,lambda:expected_state(muted),timeout=35)
    data={t:s["info"] for t,s in scopes.items()}
    (evidence/(step+"-mixer-state.json")).write_text(json.dumps(data,indent=2))
    screenshot(step+"-mixer")
    return scopes

def launch_gui(step,muted):
    global process,stage
    stage="actual Kdenlive reopen "+step
    with (evidence/(step+"-gui.log")).open("wb") as log:
        process=subprocess.Popen([str(appimage),"--no-welcome","--config",config,str(project)],stdout=log,stderr=subprocess.STDOUT)
        wait("actual editor registration",app,timeout=70)
        wait("actual File menu",find_file_menu,timeout=60)
        wait("actual monitor OpenGL",lambda:preview_gl_ready(evidence/(step+"-gui.log")),timeout=60)
        wait("actual cloned native project title",lambda:unique(app(),lambda n:n.getRoleName()=="frame" and "edit-test" in label(n)),timeout=60)
        wait("no modal after native open",lambda:not visible(app(),lambda n:n.getRoleName() in ("dialog","alert","file chooser")
                                                                            and state(n,pyatspi.STATE_MODAL)),timeout=45)
        read_ui(muted,step)

def toggle_a1(before,step):
    # Explicit observed scoped A1 control. QToolButton's real accessibility
    # action calls the application's KDualAction bound to this track id.
    controls=read_ui(before,step+"-before")
    target=controls["A1"]
    action=target["control"].queryAction()
    require(action.getName(target["actionIndex"]).casefold() in ("click","press"),"Scoped action changed")
    require(action.doAction(target["actionIndex"]),"AT-SPI direct A1 action rejected")
    data={ "track":"A1", "observed_action":target["info"]["action_label"], "action":action.getName(target["actionIndex"]),
           "accessible_scope":target["info"], "operation":"native-accessible-action" }
    (evidence/(step+"-action.json")).write_text(json.dumps(data,indent=2))
    read_ui(not before,step+"-after")

def save_actual(receiver,muted,step):
    global stage
    stage="actual native save "+step
    before=filesha(project)
    require("edit-test" in command("xdotool","getwindowfocus","getwindowname").decode(errors="replace").casefold(),
            "Cloned native project not the focused window")
    # Native documented Ctrl+S shortcut, no direct XML write.
    command("xdotool","key","ctrl+s")
    wait("native saved bytes changed "+step,lambda:project.is_file() and filesha(project)!=before,timeout=40)
    check_native_xml(receiver,step+"-saved",muted)
    read_ui(muted,step+"-saved")
    shutil.copy2(project,evidence/(step+"-saved.kdenlive"))
    return filesha(project)

def actual_render(step,expected,expected_pcm,receiver,muted,saved_sha):
    global stage
    stage="actual Ut Video native render "+step
    require(process is None,"Native editor must be closed before command line render")
    require(filesha(project)==saved_sha,"Native saved/reopened project bytes changed unexpectedly")
    check_native_xml(receiver,step+"-reopened",muted)
    out=evidence/(step+"-received.mkv")
    logp=evidence/(step+"-native-render.log")
    with logp.open("wb") as log:
        r=subprocess.run([str(appimage),"--no-welcome","--config",config,"--render","--render-preset",PRESET,str(project),str(out)],
                         stdout=log,stderr=subprocess.STDOUT,timeout=180)
    fallback=bool(re.search(rb"profile not found:|Returning default h264 profile|Returning random profile",logp.read_bytes(),re.I))
    require(r.returncode==0 and out.is_file() and not fallback,"Native lossless render failed or selected fallback")
    raw=probe(out);(evidence/(step+"-render-probe.json")).write_text(json.dumps(raw,indent=2))
    vs=[v for v in raw["streams"] if v["codec_type"]=="video"]
    audio=[a for a in raw["streams"] if a["codec_type"]=="audio"]
    ids,bad=decode_ids(out)
    picture_exact=len(vs)==1 and vs[0]["codec_name"]=="utvideo" and vs[0]["avg_frame_rate"]=="30/1" and vs[0]["width"]==1280 and vs[0]["height"]==720 and int(vs[0]["nb_read_frames"])==64 and ids==expected["pictureIds"] and not bad
    require(picture_exact,"Rendered picture expected exactly 64 original-source markers")
    (evidence/(step+"-frame-ids.json")).write_text(json.dumps({"expected":expected["pictureIds"],"actual":ids,"bad":bad},indent=2))
    require(len(audio)==1 and audio[0]["codec_name"]=="pcm_s24le" and audio[0]["sample_rate"]=="48000" and audio[0]["channels"]==2 and
            audio[0].get("channel_layout") in (None,"unknown","stereo") and int(audio[0].get("bits_per_sample",0))==24,"Not actual native 48k stereo PCM24")
    actual=command("ffmpeg","-v","error","-i",out,"-map","0:a:0","-c:a","pcm_s24le","-f","s24le","-")
    (evidence/(step+"-actual-pcm.s24le")).write_bytes(actual)
    frames=json.loads(command("ffprobe","-v","error","-select_streams","a:0","-show_frames","-show_entries",
                      "frame=pts,pts_time,pkt_duration,pkt_duration_time,nb_samples,sample_fmt,channels,channel_layout","-of","json",out))
    packets=json.loads(command("ffprobe","-v","error","-select_streams","a:0","-show_packets","-show_entries",
                       "packet=pts,pts_time,duration,duration_time,size,side_data_list","-of","json",out))
    (evidence/(step+"-audio-frames.json")).write_text(json.dumps(frames,indent=2))
    (evidence/(step+"-audio-packets.json")).write_text(json.dumps(packets,indent=2))
    cursor=0;clock=Fraction(audio[0]["time_base"]);pts_ok=True
    for f in frames["frames"]:
        pts_ok=pts_ok and "pts" in f and abs(int(f["pts"])*clock-Fraction(cursor,48000))<=clock/2
        cursor+=int(f["nb_samples"])
    require(len(actual)==102400*6 and len(expected_pcm)==102400*8 and cursor==102400 and bool(frames["frames"]) and
            frames["frames"][0].get("pts")==0 and pts_ok,"Native full sample count/PTS mismatch, no trim or realignment")
    ref=[v[0] for v in struct.iter_unpack("<f",expected_pcm)]
    require(len(ref)==204800 and all(math.isfinite(v) for v in ref),"Invalid expected PCM reference")
    errors=[abs(int.from_bytes(actual[i:i+3],"little",signed=True)-v*8388608) for i,v in zip(range(0,len(actual),3),ref)]
    result={"step":step,"native_render_exit":r.returncode,"preset_fallback":fallback,"picture_frames":len(ids),"picture_exact":picture_exact,
            "actual_pcm_s24le_48k_two_channels":True,"actual_pcm_sha256":sha(actual),"expected_float32_sha256":sha(expected_pcm),
            "samples_per_channel":len(actual)//6,"audio_pts_exact_container_clock":pts_ok,"checked_interleaved_samples":len(errors),
            "extra_tail_samples":len(actual)//6-102400,"max_abs_error_lsb":max(errors),
            "mean_abs_error_lsb":sum(errors)/len(errors),"samples_over_2_lsb":sum(v>2 for v in errors),
            "first_over_2_lsb":next((i for i,v in enumerate(errors) if v>2),None),"max_allowed_abs_error_lsb":2,
            "native_project_unchanged_by_render":filesha(project)==saved_sha,"render_sha256":filesha(out)}
    (evidence/(step+"-decoded-result.json")).write_text(json.dumps(result,indent=2))
    require(result["samples_over_2_lsb"]==0 and result["native_project_unchanged_by_render"],"Actual native edited mix or saved project mismatch")
    return result

def check_untouched(source):
    require(directory_hashes(source/"package")==SOURCE_PACKAGE and directory_hashes(package)==SOURCE_PACKAGE,
            "Original received/copy package changed during native edit")
    for n,d in SOURCE_FILES.items():
        require(filesha(source/n)==d,"Original source evidence changed: "+n)
    require(filesha(evidence/"received-original.kdenlive")==ORIGINAL_PROJECT_SHA,"Original native project copy changed")
    return True

result={"source_run":SOURCE_RUN,"source_revision":SOURCE_REVISION,"operation":"A1 native mixer mute then unmute",
        "status":"started","contract_pass":False,"source_original_native_sha256":ORIGINAL_PROJECT_SHA,
        "native_clip_level_edit_not_tested":True,"native_subtitles_not_tested":True}
source=None
try:
    version=subprocess.run([str(appimage),"--version"],capture_output=True,text=True,timeout=40)
    (evidence/"version.log").write_text(version.stdout+version.stderr)
    require(version.returncode==0 and "26.12.0" in version.stdout+version.stderr,"Unexpected native receiver version")
    source,expected,receiver=preserve_baseline()
    result["source_exact"]=True;checkpoint(result)
    launch_gui("initial",False)
    stage="actual scoped A1 mute action"
    toggle_a1(False,"mute")
    muted_sha=save_actual(receiver,True,"muted")
    close_editor()
    launch_gui("muted-reopen",True)
    require(filesha(project)==muted_sha,"Muted saved bytes changed on reopen")
    result["mute_saved_reopened"]=True
    close_editor()
    result["muted_render"]=actual_render("muted",expected,(evidence/"expected-A2.f32le").read_bytes(),receiver,True,muted_sha)
    result["source_unchanged_after_mute"]=check_untouched(source);checkpoint(result)
    launch_gui("before-restore-reopen",True)
    stage="actual scoped A1 restore action"
    toggle_a1(True,"unmute")
    restored_sha=save_actual(receiver,False,"restored")
    close_editor()
    launch_gui("restored-reopen",False)
    require(filesha(project)==restored_sha,"Restored saved bytes changed on reopen")
    result["unmute_saved_reopened"]=True
    close_editor()
    result["restored_render"]=actual_render("restored",expected,(evidence/"expected-mix.f32le").read_bytes(),receiver,False,restored_sha)
    result["source_unchanged_after_restore"]=check_untouched(source)
    result["contract_pass"]=True
    result["status"]="passed";checkpoint(result)
except BaseException as err:
    result.update(status="failed",stage=stage,error=str(err))
    if source is not None:
        try:result["source_original_and_package_unchanged"]=check_untouched(source)
        except Exception as e:result["source_original_and_package_unchanged"]=False;result["source_check_error"]=str(e)
    checkpoint(result);traceback.print_exc();diagnostics()
finally:
    if process is not None and process.poll() is None:
        process.terminate()
        try:process.wait(timeout=10)
        except subprocess.TimeoutExpired:process.kill();process.wait(timeout=10)
    process=None
sys.exit(0 if result["contract_pass"] else 1)
