#!/usr/bin/env python3
"""F11 diagnostic: actual P3Q-generated bilingual SRT sidecars in Kdenlive.
Only real accessible native menu/dialog/entry/editor operations. All
new subtitle files originate from the actual portable API; never rewrite XML.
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
work=evidence/"native"
package=work/"package"
project=work/"subtitle-edit.kdenlive"
stage="preserve and verify baseline"
process=None
config="f11-subtitle-kdenliverc"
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
ENTRY={"zh-CN":"F11-zh-CN","en-US":"F11-en-US"}
TEXTS={"zh-CN":["甲","乙"],"en-US":["EN-A","EN-B"]}
EDITED={"zh-CN":["甲","乙"],"en-US":["EN-C","EN-B"]}
P3Q="f779422ba4e57a78a7dc1bbae5e891fb57939779"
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
    if depth > 24:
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



def click(node, button=1):
    # Actual accessible component geometry, not assumed screen coordinates.
    rect = node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
    require(rect.width > 0 and rect.height > 0 and rect.x >= 0 and rect.y >= 0, "Accessible control is not on screen")
    x, y = rect.x + rect.width // 2, rect.y + rect.height // 2
    command("xdotool", "mousemove", x, y, "click", button)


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




LONG=False

def check_native_xml(receiver,step,muted=False):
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
    if LONG:
        expected["A1"][0]["length_frames"]=240
        del expected["A2"]
    exact_names=set(named)==set(expected)
    matches=exact_names and all(named[k]["entries"]==rows and named[k]["audio_track"]==(k!="V1") for k,rows in expected.items())
    separate=(matches and len({named[k]["tractor"] for k in expected})==len(expected) and
             set(refs.values())==set(targets.values()))
    hides={k:[x.get("hide") for x in v["tracks"]] for k,v in named.items()}
    expected_hides={"V1":["audio","audio"],"A1":["both","both"] if muted else ["video","video"],"A2":["video","video"]}
    if LONG: del expected_hides["A2"]
    hide_exact=hides==expected_hides
    data={"mute_serialization_exact":hide_exact,"expected_hides":expected_hides,"actual_hides":hides,"profile":pa,"profile_exact":fps==(24 if LONG else 30) and int(pa["width"])==1280 and int(pa["height"])==720,
          "resources":refs,"playlists":playlists,"named_tracks":named,"all_native_track_ranges_exact":matches,
          "distinct_native_picture_and_two_audio_tracks":separate,"native_track_mute_save_reopen":"not-tested"}
    (evidence/(step+"-native-playlists.json")).write_text(json.dumps(data,indent=2))
    require("V1" in named and named["V1"]["entries"],"Native video track missing")
    require(all(0<=e["at_frame"] and 0<e["length_frames"] and e["at_frame"]+e["length_frames"]<=(240 if LONG else min(480,6*fps))
                for t in named.values() for e in t["entries"]),"Native edit exceeds diagnostic render budget")
    require(data["profile_exact"] and matches and separate and hide_exact,
            "Native project picture/audio placement or scoped mute serialization differs")
    return data






def assert_source():
    source=baseline/"B-off-frame-overlap"
    require((baseline/"revision.txt").read_text().strip()==SOURCE_REVISION,"Wrong prior native artifact")
    require(directory_hashes(source/"package")==SOURCE_PACKAGE,"Prior source package not SHA-pinned")
    for n,d in SOURCE_FILES.items():require(filesha(source/n)==d,"Prior source file mismatch: "+n)
    return source

def prepare():
    source=assert_source()
    reference=json.loads((evidence/"p3q-subtitle-reference.json").read_text())
    require(reference["productCommit"]==P3Q and reference["sourceRun"]==SOURCE_RUN and
            reference["frames"]==64 and reference["totalSamples"]==102400 and reference["cueRanges"]==[[59,61],[61,63]],"Wrong actual P3Q reference")
    portable=evidence/"p3q-portable";manifest=json.loads((portable/"manifest.json").read_text())
    require(manifest["manifestDigest"]==reference["bundleManifestDigest"] and len(manifest["variants"])==2,"Wrong actual portable package")
    for c in reference["checks"]:
        lang=c["language"];p=portable/c["srt"]["path"]
        require(filesha(p)==c["srt"]["sha256"] and p.read_text(encoding="utf-8")==c["srtText"] and
                c["entry"]==ENTRY[lang] and c["expectedTexts"]==TEXTS[lang] and c["voiceEvidence"]["declaredLines"]==0,
                "Actual generated source subtitle file or reference mismatch")
        require(parse_srt(p,TEXTS[lang])["presentation_membership_exact"],"Generated SRT boundary wrong")
    work.mkdir();shutil.copytree(source/"package",package)
    shutil.copy2(source/"received.kdenlive",work/"received-original.kdenlive")
    shutil.copy2(source/"received.kdenlive",project)
    require(filesha(project)==ORIGINAL_PROJECT_SHA and directory_hashes(package)==SOURCE_PACKAGE,"Original native project clone changed")
    require(filesha(work/"received-original.kdenlive")==ORIGINAL_PROJECT_SHA,"Original copy changed")
    return source,portable,reference,json.loads((package/"manifest.json").read_text()),directory_hashes(portable)

FPS=30
RANGES=[[59,61],[61,63]]

def parse_srt(path,texts):
    text=path.read_text(encoding="utf-8-sig").replace("\r\n","\n").strip()
    blocks=re.split(r"\n\s*\n",text)
    cues=[]
    def ms(v):
        m=re.fullmatch(r"(\d+):([0-5]\d):([0-5]\d),(\d{3})",v.strip())
        require(m is not None,"Invalid emitted SRT timestamp "+v)
        a,b,c,d=map(int,m.groups());return ((a*60+b)*60+c)*1000+d
    for block in blocks:
        lines=block.split("\n");require(len(lines)>=3 and lines[0].isdigit(),"Invalid subtitle block")
        a,b=map(ms,lines[1].split("-->"));body="\n".join(lines[2:])
        cues.append({"start_ms":a,"end_ms":b,"text":body,
                     "nearest_frames":[(a*2*FPS+1000)//2000,(b*2*FPS+1000)//2000],
                     "presentation_frames":[(a*FPS+999)//1000,(b*FPS+999)//1000]})
    exact_text=[x["text"] for x in cues]==texts
    nearest=[x["nearest_frames"] for x in cues]==RANGES
    membership=[x["presentation_frames"] for x in cues]==RANGES
    require(exact_text and nearest,"Native SRT text or Kdenlive frame mapping mismatch: "+json.dumps(cues,ensure_ascii=False))
    return {"path":str(path.name),"sha256":filesha(path),"cues":cues,"text_exact":exact_text,"native_nearest_frame_exact":nearest,
            "presentation_membership_exact":membership}

def native_open(path,step):
    global process,project,stage
    project=path;stage="actual GUI open "+step
    with (evidence/(step+"-gui.log")).open("wb") as log:
        process=subprocess.Popen([str(appimage),"--no-welcome","--config",config,str(project)],stdout=log,stderr=subprocess.STDOUT)
        wait("Kdenlive registered",app,timeout=70)
        wait("actual File menu",find_file_menu,timeout=60)
        wait("real OpenGL monitor",lambda:preview_gl_ready(evidence/(step+"-gui.log")),timeout=60)
        wait("actual cloned subtitle project title",lambda:unique(app(),lambda n:n.getRoleName()=="frame" and project.stem in label(n)),timeout=60)
        wait("no native modal",lambda:not visible(app(),lambda n:n.getRoleName() in ("dialog","alert","file chooser")
                                                                  and state(n,pyatspi.STATE_MODAL)))
        screenshot(step+"-opened")

def button(root,name,roles=("push button","check box")):
    return unique(root,lambda n:n.getRoleName() in roles and label(n)==name and state(n,pyatspi.STATE_ENABLED))

def sub_action(name,step):
    root=app();reject_native_errors(root)
    sequence=wait("unique Sequence menu",lambda:unique(app(),lambda n:n.getRoleName()=="menu item" and label(n)=="sequence"
                                                                      and state(n,pyatspi.STATE_ENABLED)))
    click(sequence)
    sub=wait("actual accessible Subtitles submenu",lambda:unique(app(),lambda n:n.getRoleName() in ("menu item","menu") and label(n)=="subtitles"))
    click(sub)
    action=wait("actual accessible "+name,lambda:unique(app(),lambda n:n.getRoleName()=="menu item"
          and label(n).rstrip(".")==name and state(n,pyatspi.STATE_ENABLED)))
    screenshot(step+"-menu")
    click(action)

def dialog(name):
    return unique(app(),lambda n:n.getRoleName()=="dialog" and label(n).split(" — ")[0]==name)

def read_text(node):
    try:return node.queryText().getText(0,-1)
    except (NotImplementedError,RuntimeError,AttributeError):return None

def editable_nodes(root):
    return visible(root,lambda n:n.getRoleName() in ("text","entry") and state(n,pyatspi.STATE_EDITABLE) and state(n,pyatspi.STATE_ENABLED))

def set_text(node,value):
    require(node.queryEditableText().setTextContents(str(value)),"Accessible text entry rejected")
    require(read_text(node)==str(value),"Accessible exact text readback mismatch")

def set_checked(root,name,value):
    n=wait("actual checkbox "+name,lambda:button(root,name,("check box",)))
    if state(n,pyatspi.STATE_CHECKED)!=value:click(n)
    wait("checkbox state "+name,lambda:(q:=button(root,name,("check box",))) and state(q,pyatspi.STATE_CHECKED)==value)
    return True

def import_one(portable,ref,lang):
    global stage
    stage="actual import "+lang
    path=portable/ref["srt"]["path"]
    require(filesha(path)==ref["srt"]["sha256"],"Original portable SRT changed before import")
    source_text=path.read_text(encoding="utf-8")
    sub_action("import subtitle file",lang+"-import")
    d=wait("actual Import Subtitle dialog",lambda:dialog("import subtitle"))
    # Native dialog has only one enabled editable text input before
    # Create New Subtitle Track enables its second entry. If not uniquely
    # observable, stop instead of typing a path into an unknown field.
    set_checked(d,"create new subtitle track",False)
    set_checked(d,"import at timeline cursor position",False)
    set_checked(d,"transform framerate",False)
    # 26.12.0 actual AT-SPI capture exposes no editable KUrlRequester URL
    # field, but the native Browse button beside "Subtitle file:" is
    # visible. Navigate that real chooser instead of assuming a URL input.
    label_node=wait("actual Subtitle file label",lambda:unique(d,lambda n:n.getRoleName()=="label" and label(n)=="subtitle file:"))
    label_rect=label_node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
    def browse_for_file():
        candidates=[]
        for n in visible(d,lambda n:n.getRoleName()=="push button" and state(n,pyatspi.STATE_ENABLED)):
            r=n.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
            # Bound by live label geometry, not screenshot pixel coordinates.
            if r.width>0 and r.height>0 and r.x>=label_rect.x+label_rect.width and abs((r.y+r.height/2)-(label_rect.y+label_rect.height/2))<=max(r.height,label_rect.height)/2:
                candidates.append(n)
        return candidates[0] if len(candidates)==1 else None
    browse=wait("unique enabled native Browse next to Subtitle file label",browse_for_file)
    screenshot(lang+"-before-file-browse")
    click(browse)
    def chooser():
        return unique(app(),lambda n:n.getRoleName() in ("dialog","file chooser") and
            label(n)!=label(d) and any(label(c)=="open" for c in visible(n,lambda c:c.getRoleName()=="push button")))
    file_dialog=wait("actual native subtitle file chooser",chooser)
    screenshot(lang+"-native-file-chooser")
    enter_file(file_dialog,path,"open")
    wait("actual native chooser closed",lambda:chooser() is None)
    d=wait("actual Import Subtitle dialog after browse",lambda:dialog("import subtitle"))
    normalized=lambda s:"\n".join(line for line in str(s).replace("\r\n","\n").split("\n") if line.strip())
    preview=wait("actual subtitle preview exact decoded file",lambda:unique(d,lambda n:n.getRoleName()=="text"
                 and not state(n,pyatspi.STATE_EDITABLE) and normalized(read_text(n))==normalized(source_text)),timeout=25)
    require(read_text(preview) is not None,"No actual decoded preview")
    set_checked(d,"create new subtitle track",True)
    ns=[n for n in editable_nodes(d) if read_text(n)!=str(path)]
    require(len(ns)==1 and read_text(ns[0]) in ("","Subtitle Track Name"),"New subtitle track name field is ambiguous")
    set_text(ns[0],ENTRY[lang])
    # enter_file already checked exact selected path readback. The visible
    # decoded preview must still exactly match those file bytes.
    values=[read_text(n) for n in editable_nodes(d)]
    require(ENTRY[lang] in values and normalized(read_text(preview))==normalized(source_text),
            "Import native dialog lost exact source preview or entry")
    toggles={n:state(button(d,n,("check box",)),pyatspi.STATE_CHECKED) for n in
        ("create new subtitle track","import at timeline cursor position","transform framerate")}
    require(toggles=={"create new subtitle track":True,"import at timeline cursor position":False,"transform framerate":False},
            "Unexpected import offset/rate or replacement")
    data={"language":lang,"entry":ENTRY[lang],"source_sha256":filesha(path),"preview":read_text(preview),"controls":toggles,
          "encoding_controls":[n.name for n in visible(d,lambda n:n.getRoleName()=="combo box")]}
    (evidence/(lang+"-import-dialog.json")).write_text(json.dumps(data,ensure_ascii=False,indent=2))
    screenshot(lang+"-actual-import-dialog")
    ok=wait("exact Import OK",lambda:button(d,"ok"))
    click(ok);wait("actual Import Subtitle dialog closed",lambda:dialog("import subtitle") is None,timeout=45)
    require(filesha(path)==ref["srt"]["sha256"],"Import changed source SRT")

def select_entry(lang,step):
    global stage
    stage="actual independent subtitle entry "+step
    sub_action("manage subtitles",step+"-manage")
    d=wait("actual Manage Subtitles dialog",lambda:dialog("manage subtitles"))
    tab=wait("actual Layers and Content tab",lambda:unique(d,lambda n:n.getRoleName()=="page tab" and label(n)=="layers and content"))
    if not state(tab,pyatspi.STATE_SELECTED):click(tab)
    def entries():
        # Qt also exposes names under the hidden Styles list; its children
        # may still report SHOWING. Scope to the one shown list with both entries.
        candidates=[]
        for sidebar in visible(d,lambda n:n.getRoleName()=="list"):
            found={k:unique(sidebar,lambda n:n.getRoleName()=="list item" and (n.name or "").strip()==name) for k,name in ENTRY.items()}
            if all(found.values()):candidates.append(found)
        return candidates[0] if len(candidates)==1 else None
    items=wait("two uniquely named subtitle entries in actual Qt sidebar",entries,timeout=30)
    item=items[lang]
    if not state(item,pyatspi.STATE_SELECTED):click(item)
    def selected():
        q=entries()
        return q if q and all(state(n,pyatspi.STATE_SELECTED)==(k==lang) for k,n in q.items()) else None
    chosen=wait("actual unique selected language entry "+lang,selected,timeout=30)
    # Actual selected list item is the controller's current subtitle model;
    # an official separate SRT export below independently demonstrates content.
    (evidence/(step+"-entry.json")).write_text(json.dumps({"active":lang,"entries":{k:{"label":n.name,"selected":state(n,pyatspi.STATE_SELECTED)}
        for k,n in chosen.items()},"visible_event_cells":[n.name for n in visible(d,lambda n:n.getRoleName()=="table cell" and n.name)]},ensure_ascii=False,indent=2))
    screenshot(step+"-entry-manager")
    click(wait("actual subtitle manager Close",lambda:button(d,"close")))
    wait("manager closed",lambda:dialog("manage subtitles") is None)
    return True

def export_one(lang,step,texts):
    global stage
    stage="actual official SRT export "+step
    path=evidence/(step+".srt");require(not path.exists(),"Do not overwrite SRT export")
    sub_action("export subtitle file",step+"-export")
    d=wait("actual native subtitle export file dialog",lambda:unique(app(),lambda n:n.getRoleName() in ("dialog","file chooser")
             and any(label(c)=="save" for c in visible(n,lambda c:c.getRoleName()=="push button"))))
    enter_file(d,path,"save")
    wait("actual exported SRT exists",lambda:path.is_file() and path.stat().st_size>20,timeout=40)
    require(not visible(app(),lambda n:n.getRoleName() in ("dialog","alert","file chooser") and state(n,pyatspi.STATE_MODAL)),"Unexpected native export dialog")
    value=parse_srt(path,texts)
    value["language"]=lang
    (evidence/(step+"-srt-result.json")).write_text(json.dumps(value,ensure_ascii=False,indent=2))
    return value

def described_button(name):
    # Source fixes these real tooltip strings; match a unique observed Qt
    # button name or description, never guess an icon location.
    def match(n):
        if n.getRoleName()!="push button" or not state(n,pyatspi.STATE_ENABLED):return False
        description=(n.description or "").strip().casefold()
        return label(n)==name or description==name or description.startswith(name+"\n")
    return unique(app(),match)

def selected_editor(text):
    return unique(app(),lambda n:n.getRoleName() in ("text","entry") and state(n,pyatspi.STATE_EDITABLE)
             and state(n,pyatspi.STATE_ENABLED) and read_text(n)==text)

def native_press(node,description):
    names=node.queryAction()
    a=[i for i in range(names.nActions) if names.getName(i).casefold() in ("click","press")]
    require(len(a)==1 and names.doAction(a[0]),"No verified native activation for "+description)

def visible_long_duration(step):
    # The actual timeline toolbar in the last AT-SPI artifact exposed
    # "00:00:00:16 / 00:00:02:04"; require actual 10s total before editing.
    def duration():
        n=unique(app(),lambda n:n.getRoleName()=="push button" and re.fullmatch(r"\d\d:\d\d:\d\d:\d\d / 00:00:10:00",n.name or ""))
        return n.name if n else None
    val=wait("software-visible actual 24fps 240-frame total",duration,timeout=30)
    (evidence/(step+"-native-duration.json")).write_text(json.dumps({"toolbar":val,"fps":24,"frames":240,"seconds":10},indent=2))
    screenshot(step+"-native-duration")
    return val

def native_long_import(receiver):
    global project,stage,process
    stage="native File OTIO import actual ten-second AIVORA receiver package"
    with (evidence/"long-import-gui.log").open("wb") as log:
        process=subprocess.Popen([str(appimage),"--no-welcome","--config",config],stdout=log,stderr=subprocess.STDOUT)
        wait("Kdenlive AT-SPI registration",app,timeout=70)
        wait("main File menu",find_file_menu,timeout=60)
        wait("actual monitor OpenGL renderer",lambda:preview_gl_ready(evidence/"long-import-gui.log"),timeout=60)
        open_menu("opentimelineio import")
        d=wait("native OpenTimelineIO Import",lambda:unique(app(),lambda n:n.getRoleName()=="dialog" and label(n)=="opentimelineio import — kdenlive"))
        enter_file(d,package/"timeline.otio","open")
        time.sleep(3)
        wait("real import dialogs closed",lambda:not visible(app(),lambda n:n.getRoleName() in ("dialog","alert","file chooser") and
             (state(n,pyatspi.STATE_MODAL) or label(n) in ("importing opentimelineio","importing opentimelineio — kdenlive","opentimelineio import — kdenlive"))),timeout=90)
        visible_long_duration("imported-long")
        open_menu("save as")
        d=wait("native Save As dialog",lambda:unique(app(),lambda n:n.getRoleName() in ("dialog","file chooser") and
              any(label(c)=="save" for c in visible(n,lambda c:c.getRoleName()=="push button"))))
        enter_file(d,project,"save")
        wait("native actual long project saved",lambda:project.is_file() and project.stat().st_size>1000)
        check_native_xml(receiver,"initial-long",False)
        close_editor()
    native_open(project,"initial-long")
    visible_long_duration("reopened-long")

def long_lane():
    # Distinguish the View dock from the checkable Sequence > Subtitles >
    # Edit Subtitle Tool, which controls track visibility in v26.12.0.
    def lane_action():
        menu=wait("Sequence",lambda:unique(app(),lambda n:n.getRoleName()=="menu item" and label(n)=="sequence"))
        click(menu)
        sub=wait("actual Sequence Subtitles",lambda:unique(app(),lambda n:n.getRoleName() in ("menu item","menu") and label(n)=="subtitles"))
        click(sub)
        return wait("Edit Subtitle Tool native QAction",lambda:unique(app(),lambda n:n.getRoleName() in ("menu item","check menu item")
                    and label(n)=="edit subtitle tool" and state(n,pyatspi.STATE_ENABLED)))
    action=lane_action()
    if not state(action,pyatspi.STATE_CHECKED):
        click(action)
        action=lane_action()
    require(state(action,pyatspi.STATE_CHECKED),"Edit Subtitle Tool did not enable actual timeline track")
    command("xdotool","key","Escape","Escape")
    fit=wait("native Fit Zoom to Project",lambda:unique(app(),lambda n:n.getRoleName()=="push button" and label(n)=="fit zoom to project" and state(n,pyatspi.STATE_ENABLED)))
    native_press(fit,"fit zoom to project")
    visible_long_duration("after-fit")
    # Native Timeline.qml track-header wheel handler scrolls vertically.
    # Last artifact had the subtitle header visible but the content scrolled
    # beyond its cue body. Move one verified header region to the top.
    def header():
        candidates=[]
        for n in visible(app(),lambda n:n.getRoleName()=="combo box" and (n.name or "").strip()=="Long-EN"):
            r=n.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
            if r.x>=20 and r.y>=450 and r.x+r.width<=350 and 0<r.height<100:
                candidates.append((r.x,r.y,r.width,r.height))
        return candidates[0] if len(set(candidates))==1 else None
    h=wait("actual visible Long-EN timeline header",header,timeout=10)
    x,y,w,height=h
    command("xdotool","mousemove",max(25,x-30),y+height//2,"click","--repeat","12","--delay","50","4")
    time.sleep(.5)
    # Extract actual clip rectangles from v26.12 SubTitle.qml's unselected
    # textfield fill #ccccff. Require the TWO collinear spans and gap from
    # the independently exported SRT, not a fixed screen or widget guess.
    def geometry():
        from PIL import Image
        from io import BytesIO
        img=Image.open(BytesIO(command("import","-window","root","png:-"))).convert("RGB")
        w,h=img.size
        px=img.load();hits=[]
        for y in range(h//3,h-5,2):
            row=[]
            x=0
            while x<w:
                if px[x,y]!=(204,204,255):
                    x+=1;continue
                a=x
                while x<w and px[x,y]==(204,204,255):x+=1
                if x-a>=25:row.append((a,x))
            for a,b in row:
                for c,d in row:
                    if b>=c:continue
                    scale=(c-a)/75.0
                    if not 1.25<=scale<=12:continue
                    if abs((b-a)-30*scale)>7 or abs((d-c)-120*scale)>10:continue
                    # Both sides of centers need vertical body, excluding ruler/handles.
                    x0=(c+d)//2
                    if not all(px[k,y]==(204,204,255) for k in (c+8,d-9)):continue
                    hits.append((a,b,c,d,y,x0))
        if not hits:return None
        groups={}
        for a,b,c,d,y,x in hits:groups.setdefault((a,b,c,d),[]).append(y)
        options=[(a,b,c,d,min(ys),max(ys)) for (a,b,c,d),ys in groups.items() if len(ys)>=2 and 4<=max(ys)-min(ys)<=100]
        if len(options)!=1:return None
        a,b,c,d,top,bottom=options[0]
        img.save(evidence/"visible-two-long-controls.png")
        return {"witness_x":[a,b],"target_x":[c,d],"row_y":[top,bottom],"click":[(c+d)//2,(top+bottom)//2],"actual_width_px":d-c}
    return wait("two visible QML cue bodies with measured 30:120 width and 45 frame gap",geometry,timeout=24)

def long_edit():
    global stage
    stage="visible separated long native cue selection"
    win=command("xdotool","getactivewindow").decode().strip()
    require(project.stem in command("xdotool","getwindowname",win).decode(errors="replace").casefold(),"Wrong native project")
    command("xdotool","windowmove",win,"20","20")
    command("xdotool","windowsize","--sync",win,"1540","940")
    command("xdotool","windowactivate","--sync",win)
    visible_long_duration("preselection")
    g=long_lane()
    (evidence/"native-longcue-geometry.json").write_text(json.dumps(g,indent=2))
    gui=evidence/"initial-long-gui.log";pos=gui.stat().st_size
    require(project.stem in command("xdotool","getwindowfocus","getwindowname").decode(errors="replace").casefold(),"Focus not on diagnostic project")
    command("xdotool","mousemove",*g["click"],"click","1")
    def clicked():
        logs=gui.read_bytes()[pos:].decode(errors="replace")
        got=re.findall(r"ENTERED ITEM CLICKED:\s*(.*?)\s+ID:\s*(\d+)\s*START FRAME:\s*(\d+)",logs)
        if got:(evidence/"observed-native-target.json").write_text(json.dumps(got))
        return len(got)==1 and got[0][0]=="LIGHTHOUSE" and got[0][2]=="90"
    wait("native QML receipt LIGHTHOUSE frame 90 before any edit",clicked,timeout=12)
    # Native SubTitle.qml onDoubleClicked enables its exact inline text
    # editor. Commit by Return (onEditingFinished). Never edit project XML.
    time.sleep(.5)
    command("xdotool","click","--repeat","2","--delay","90","1")
    def focus_exact(text):
        return unique(app(),lambda n:n.getRoleName() in ("text","entry") and state(n,pyatspi.STATE_EDITABLE)
                    and state(n,pyatspi.STATE_ENABLED) and state(n,pyatspi.STATE_FOCUSED) and read_text(n)==text)
    wait("focused exact inline LIGHTHOUSE text",lambda:focus_exact("LIGHTHOUSE"),timeout=16)
    screenshot("actual-focused-LIGHTHOUSE")
    stage="native long caption edit"
    command("xdotool","key","ctrl+a");command("xdotool","type","--clearmodifiers","HARBOR")
    wait("focused inline replacement",lambda:focus_exact("HARBOR"),timeout=6)
    command("xdotool","key","Return")
    screenshot("long-cue-commit")

def subtitle_xml(path,lang,disabled,step):
    r=ET.parse(path).getroot()
    props=r.findall(".//property")
    lists=[p for p in props if p.get("name","").endswith("subtitlesList")]
    active=[p for p in props if p.get("name","").endswith("activeSubtitleIndex")]
    require(len(lists)==1 and len(active)==1,"Native project subtitle entry metadata missing or ambiguous")
    entries=json.loads(lists[0].text or "[]")
    found={e["name"]:e for e in entries if e.get("name") in ENTRY.values()}
    require(set(found)==set(ENTRY.values()) and len({int(e["id"]) for e in found.values()})==2,"Native subtitle language entries not independent")
    require(int(active[0].text)==int(found[ENTRY[lang]]["id"]),"Native active subtitle entry differs from selected language")
    filters=[]
    for f in r.findall(".//filter"):
        values={p.get("name"):p.text for p in f.findall("property")}
        if values.get("mlt_service")=="avfilter.subtitles":filters.append(values)
    require(len(filters)==1,"Native subtitle filter missing or ambiguous")
    require((filters[0].get("disable","0")=="1")==disabled,"Native saved subtitle filter enable state wrong")
    # Both named entries must have separately persisted data. Kdenlive uses
    # <project-file[-sequence-uuid][-entry-id]>.ass per official subTitlePath.
    sidecars={}
    for n,e in found.items():
        id=int(e["id"]);filename=path.name
        candidates=[x for x in work.glob(filename+"*.ass") if x.is_file() and
                    (x.name.endswith("-"+str(id)+".ass") if id>0 else x.name==filename+".ass")]
        require(len(candidates)==1,"Native saved sidecar for "+n+" absent/ambiguous")
        sidecars[n]={"id":id,"path":candidates[0].name,"sha256":filesha(candidates[0])}
    require(len({v["path"] for v in sidecars.values()})==2,"Native language ASS files not distinct")
    out={"active":lang,"active_id":int(active[0].text),"entries":entries,"saved_sidecars":sidecars,
         "filter_disabled":disabled,"subtitle_filter":filters[0],"project_sha256":filesha(path)}
    (evidence/(step+"-native-subtitles.json")).write_text(json.dumps(out,ensure_ascii=False,indent=2))
    return out

def save_as(receiver,lang,disabled,step):
    global project,stage
    stage="actual native Save As "+step
    target=work/(step+".kdenlive")
    require(not target.exists(),"Do not overwrite native project")
    open_menu("save as")
    d=wait("actual Save As dialog",lambda:unique(app(),lambda n:n.getRoleName() in ("dialog","file chooser")
          and any(label(c)=="save" for c in visible(n,lambda c:c.getRoleName()=="push button"))))
    enter_file(d,target,"save")
    wait("actual new saved native project",lambda:target.is_file() and target.stat().st_size>1000,timeout=45)
    project=target
    wait("actual new native title",lambda:unique(app(),lambda n:n.getRoleName()=="frame" and target.stem in label(n)))
    check_native_xml(receiver,step+"-saved",False)
    data=subtitle_xml(project,lang,disabled,step+"-saved")
    screenshot(step+"-saved")
    return project,data["project_sha256"]

def render_actual(path,step,receiver,lang,disabled,source,original_sha):
    global project,stage
    project=path;stage="actual native Ut Video render "+step
    require(process is None and filesha(path)==original_sha,"Project must be exact saved/reopened bytes")
    check_native_xml(receiver,step+"-reopened",False)
    subtitle_xml(project,lang,disabled,step+"-reopened")
    out=evidence/(step+".mkv");logp=evidence/(step+"-native-render.log")
    with logp.open("wb") as log:
        r=subprocess.run([str(appimage),"--no-welcome","--config",config,"--render","--render-preset",PRESET,str(path),str(out)],
                         stdout=log,stderr=subprocess.STDOUT,timeout=180)
    require(r.returncode==0 and out.is_file() and not re.search(rb"profile not found:|Returning default h264 profile|Returning random profile",
            logp.read_bytes(),re.I),"Native lossless render failed/fallback")
    p=probe(out);(evidence/(step+"-render-probe.json")).write_text(json.dumps(p,indent=2))
    v=[q for q in p["streams"] if q["codec_type"]=="video"];a=[q for q in p["streams"] if q["codec_type"]=="audio"]
    require(len(v)==len(a)==1 and v[0]["codec_name"]=="utvideo" and int(v[0]["nb_read_frames"])==64 and
            v[0]["width"]==1280 and v[0]["height"]==720 and v[0]["avg_frame_rate"]=="30/1" and
            a[0]["codec_name"]=="pcm_s24le" and a[0]["sample_rate"]=="48000" and a[0]["channels"]==2,"Actual native lossless picture/PCM shape wrong")
    raw=command("ffmpeg","-v","error","-i",out,"-map","0:a:0","-c:a","pcm_s24le","-f","s24le","-")
    (evidence/(step+"-actual.s24le")).write_bytes(raw)
    ref=(source/"expected-mix.f32le").read_bytes()
    frames=json.loads(command("ffprobe","-v","error","-select_streams","a:0","-show_frames","-show_entries",
                     "frame=pts,nb_samples","-of","json",out))
    (evidence/(step+"-audio-frames.json")).write_text(json.dumps(frames,indent=2))
    clock=Fraction(a[0]["time_base"]);cursor=0;pts=True
    for f in frames["frames"]:
        pts=pts and "pts" in f and abs(int(f["pts"])*clock-Fraction(cursor,48000))<=clock/2
        cursor+=int(f["nb_samples"])
    require(len(raw)==614400 and len(ref)==819200 and cursor==102400 and pts and frames["frames"][0]["pts"]==0,
            "Actual native full PCM length/PTS mismatch")
    errors=[abs(int.from_bytes(raw[i:i+3],"little",signed=True)-q[0]*8388608) for i,q in zip(range(0,len(raw),3),struct.iter_unpack("<f",ref))]
    data={"native_render_sha256":filesha(out),"actual_pcm_sha256":sha(raw),"actual_samples_per_channel":102400,
          "checked_interleaved_samples":len(errors),"max_abs_error_lsb":max(errors),"samples_over_2_lsb":sum(x>2 for x in errors),
          "extra_tail_samples":0,"actual_pts":pts,"picture_frames":64,"project_unchanged_by_render":filesha(path)==original_sha}
    (evidence/(step+"-render-result.json")).write_text(json.dumps(data,indent=2))
    require(data["samples_over_2_lsb"]==0 and data["project_unchanged_by_render"],"Native subtitle edit changed PCM or project bytes")
    return out,data


def visibility(clean,zh,en,reference):
    # Full decoded 8-bit YUV420P, all three planes for the exact 64-frame
    # bounded fixture. Unchanged frames and pixels outside lower 30% must
    # equal the actual native clean-render reference.
    width,height=1280,720;luma=width*height;chroma=luma//4;n=luma+2*chroma
    def decode(p):
        b=command("ffmpeg","-v","error","-i",p,"-map","0:v:0","-pix_fmt","yuv420p","-f","rawvideo","-threads","1","-")
        require(len(b)==64*n,"Actual native decoded picture size differs")
        return b
    clean_ids,bad=decode_ids(clean)
    require(clean_ids==reference["pictureIds"] and not bad,"Clean native pictures changed")
    base=decode(clean);data={"clean_picture_ids":clean_ids,"clean_full_yuv420p_sha256":sha(base),"expected_changed_frames":[59,60,61,62]}
    outputs={}
    for lang,p in (("zh-CN",zh),("en-US",en)):
        b=decode(p);outputs[lang]=b
        changed=[];boxes=[];outside=[]
        for i in range(64):
            a=base[i*n:(i+1)*n];q=b[i*n:(i+1)*n]
            if a==q:continue
            changed.append(i)
            points=[];counts=[]
            for offset,size,w,scale in ((0,luma,width,1),(luma,chroma,width//2,2),(luma+chroma,chroma,width//2,2)):
                ds=[j for j,(x,y) in enumerate(zip(a[offset:offset+size],q[offset:offset+size])) if x!=y]
                counts.append(len(ds))
                points.extend(((j%w)*scale,(j//w)*scale) for j in ds)
            xs=[j[0] for j in points];ys=[j[1] for j in points]
            bounds=[min(xs),min(ys),max(xs),max(ys)]
            if bounds[1]<int(height*.7):outside.append(i)
            boxes.append({"frame":i,"differing_Y_U_V_samples":counts,"bbox_xyxy":bounds})
        data[lang]={"changed_frames":changed,"boxes":boxes,"unexpected_above_caption_region":outside,
                    "exact_visible_boundaries":changed==[59,60,61,62] and not outside}
    diffs=[i for i in range(64) if outputs["zh-CN"][i*n:(i+1)*n]!=outputs["en-US"][i*n:(i+1)*n]]
    data["different_languages_visible_frames"]=diffs
    # Real native-decoded glyph/image evidence at each boundary.
    for name,p in (("clean",clean),("zh",zh),("en",en)):
        command("ffmpeg","-v","error","-nostdin","-i",p,"-vf","select='between(n,58,63)'","-fps_mode","passthrough","-frames:v","6",
                evidence/(name+"-boundary-%02d.png"))
    data["contract_pass"]=all(data[k]["exact_visible_boundaries"] for k in ("zh-CN","en-US")) and diffs==[59,60,61,62]
    (evidence/"actual-subtitle-visibility.json").write_text(json.dumps(data,indent=2))
    return data

result={"source_run":SOURCE_RUN,"source_fixture_origin":P3Q,"executed_product_commit":"e987706e15346b653b29d7765f0ab8a0c97da770","status":"started","contract_pass":False,
        "one_active_language_only":True,"not_spoken_language_or_reading_quality_test":True}
source=portable=before_portable=None
try:
    version=subprocess.run([str(appimage),"--version"],capture_output=True,text=True,timeout=40)
    (evidence/"version.log").write_text(version.stdout+version.stderr)
    require(version.returncode==0 and "26.12.0" in version.stdout+version.stderr,"Unexpected native version")
    source,portable,reference,receiver,before_portable=prepare()
    # Relocate only the disposable package and native project. No XML
    # mutation, manual absolute-path substitution, original file or media edit.
    stage="relative native project relocation"
    old_work=work
    work=old_work.with_name("native relocated 中文")
    require(not work.exists(),"Do not overwrite relocated fixture")
    old_work.rename(work)
    package=work/"package"
    project=work/"subtitle-edit.kdenlive"
    require(not old_work.exists() and filesha(project)==ORIGINAL_PROJECT_SHA and directory_hashes(package)==SOURCE_PACKAGE,
            "Relative media relocation changed original native fixture or source bytes")
    result["relative_project_relocated"]=True
    result["actual_p3q_portable_verified"]=True
    check_native_xml(receiver,"baseline",False);checkpoint(result)
    native_open(project,"initial")
    refs={c["language"]:c for c in reference["checks"]}
    import_one(portable,refs["zh-CN"],"zh-CN");result["zh_imported"]=True;checkpoint(result)
    import_one(portable,refs["en-US"],"en-US");result["en_imported"]=True;checkpoint(result)
    select_entry("zh-CN","preedit-zh");result["preedit_zh"]=export_one("zh-CN","preedit-zh",TEXTS["zh-CN"])
    select_entry("en-US","preedit-en");result["preedit_en"]=export_one("en-US","preedit-en",TEXTS["en-US"])
    checkpoint(result)
    # Old short project separately retains precise timing; save it and
    # close it before opening an independently exported real long project.
    result["adjacent_timing_passed"]=all(result[k]["presentation_membership_exact"] for k in ("preedit_zh","preedit_en"))
    require(result["adjacent_timing_passed"],"Adjacent original did not survive native import/export")
    edge_project=work/"adjacent-only.kdenlive"
    open_menu("save as")
    d=wait("actual Save As dialog for independent short project",lambda:unique(app(),lambda n:n.getRoleName() in ("dialog","file chooser") and
       any(label(c)=="save" for c in visible(n,lambda c:c.getRoleName()=="push button"))))
    enter_file(d,edge_project,"save")
    wait("independent short project saved",lambda:edge_project.is_file() and edge_project.stat().st_size>1000)
    edge_sha=filesha(edge_project)
    close_editor()
    old_work=work
    old_package=package
    require(filesha(edge_project)==edge_sha and directory_hashes(old_package)==SOURCE_PACKAGE,"Adjacent project/media unexpectedly changed")
    LONG=True;FPS=24
    RANGES=[[15,45],[90,210]]
    ENTRY={"zh-CN":"Long-ZH","en-US":"Long-EN"}
    TEXTS={"zh-CN":["日出","海港灯塔"],"en-US":["SUNRISE","LIGHTHOUSE"]}
    EDITED={"zh-CN":TEXTS["zh-CN"],"en-US":["SUNRISE","HARBOR"]}
    controls=json.loads((evidence/"long-control-reference.json").read_text())
    require(controls["frames"]==240 and controls["fps"]==24 and controls["samples"]==480000 and controls["otioDurations"]==[10,10]
            and controls["longRanges"]==RANGES and controls["receiverVideo"][0]["nb_read_frames"]=="240"
            and any(x["codec_type"]=="video" and x["nb_read_frames"]=="240" for x in controls["renderStreams"]),"Wrong actual product long fixture")
    long_src=evidence/"long-fixture"
    require(directory_hashes(long_src)==controls["fileHashes"],"Preflight-verified actual project changed")
    work=evidence/"native-long-relocated 中文";work.mkdir()
    package=work/"package";shutil.copytree(long_src/"receiver",package)
    long_package_hashes=directory_hashes(package)
    require(long_package_hashes==directory_hashes(long_src/"receiver"),"Copy changed receiver package")
    receiver=json.loads((package/"manifest.json").read_text())
    project=work/"long-actual-import.kdenlive"
    native_long_import(receiver)
    result["actual_long_av_imported"]=True;checkpoint(result)
    long_refs={r["language"]:r for r in controls["longRefs"]}
    def controls_unchanged():
        return len(long_refs)==2 and all(filesha(evidence/r["srt"]["path"])==r["srt"]["sha256"] for r in long_refs.values()) and directory_hashes(long_src)==controls["fileHashes"] and directory_hashes(package)==long_package_hashes
    for lang,step in (("zh-CN","long-zh"),("en-US","long-en")):
        import_one(evidence,long_refs[lang],lang)
    for lang,step in (("zh-CN","long-zh"),("en-US","long-en")):
        select_entry(lang,step)
        result[step]=export_one(lang,step,TEXTS[lang])
        require(result[step]["presentation_membership_exact"],"Long control native pre-edit mismatch")
    checkpoint(result)
    long_edit()
    result["postedit_en"]=export_one("en-US","postedit-en",EDITED["en-US"]);checkpoint(result)
    en,en_sha=save_as(receiver,"en-US",False,"subtitle-en")
    close_editor()
    native_open(en,"en-reopen")
    require(filesha(en)==en_sha,"Native saved EN project changed on open")
    visible_long_duration("post-edit-reopen")
    check_native_xml(receiver,"post-edit-reopen",False)
    select_entry("zh-CN","reopened-zh");result["reopened_zh"]=export_one("zh-CN","reopened-zh",TEXTS["zh-CN"])
    select_entry("en-US","reopened-en");result["reopened_en"]=export_one("en-US","reopened-en",EDITED["en-US"])
    result["both_entries_preserved_after_edit_and_reopen"]=True;checkpoint(result)
    close_editor()
    result["source_untouched"]=(assert_source().is_dir() and directory_hashes(old_package)==SOURCE_PACKAGE and
        filesha(old_work/"received-original.kdenlive")==ORIGINAL_PROJECT_SHA and filesha(edge_project)==edge_sha and
        directory_hashes(portable)==before_portable and controls_unchanged())
    result["contract_pass"]=(result["source_untouched"] and result["relative_project_relocated"] and result["actual_long_av_imported"] and
        all(result[k]["presentation_membership_exact"] for k in ("preedit_zh","preedit_en","long-en","long-zh","postedit_en","reopened_zh","reopened_en")))
    # Render is independently reported; successful restart/edit is not proof
    # of subtitle pixels or original master audio. Keep failure separate.
    result["native_render"]="not verified"
    checkpoint(result)
    stage="separate actual saved long fixture render"
    try:
        out=evidence/"long-edited.mkv";logp=evidence/"long-native-render.log"
        with logp.open("wb") as log:
            rr=subprocess.run([str(appimage),"--no-welcome","--config",config,"--render","--render-preset",PRESET,str(en),str(out)],stdout=log,stderr=subprocess.STDOUT,timeout=180)
        require(rr.returncode==0 and out.is_file() and filesha(en)==en_sha,"Render failed or changed project file")
        pp=probe(out);vid=[v for v in pp["streams"] if v["codec_type"]=="video"]
        require(len(vid)==1 and vid[0]["codec_name"]=="utvideo" and int(vid[0]["nb_read_frames"])==240 and vid[0]["avg_frame_rate"]=="24/1","Expected 240-frame 24fps native lossless render")
        actual=command("ffmpeg","-v","error","-i",out,"-map","0:a:0","-c:a","pcm_f32le","-f","f32le","-")
        expected=command("ffmpeg","-v","error","-i",long_src/"actual-product-master.wav","-map","0:a:0","-c:a","pcm_f32le","-f","f32le","-")
        require(len(actual)==len(expected)==480000*8,"Actual native render audio sample count changed")
        errors=[abs(x[0]-y[0])*8388608 for x,y in zip(struct.iter_unpack("<f",actual),struct.iter_unpack("<f",expected))]
        require(max(errors)<=2,"Native long render changed reference PCM")
        result["native_render"]={"frames":240,"fps":24,"samplesPerChannel":480000,"maxPcmErrorLSB24":max(errors),"sha256":filesha(out),"subtitlePixelQualityVerified":False}
    except Exception as ex:
        result["native_render"]={"status":"not verified","reason":str(ex)}
    result["status"]="passed" if result["contract_pass"] else "measured-contract-mismatch";checkpoint(result)
except BaseException as err:
    result.update(status="failed",stage=stage,error=str(err))
    if source is not None:
        try:
            result["source_untouched"]=assert_source().is_dir() and directory_hashes(old_package if LONG else package)==SOURCE_PACKAGE and directory_hashes(portable)==before_portable
            if LONG:result["long_fixture_source_untouched"]=directory_hashes(long_src)==controls["fileHashes"]
        except Exception as exc:result["source_check_error"]=str(exc)
    checkpoint(result);traceback.print_exc();diagnostics()
finally:
    if process is not None and process.poll() is None:
        process.terminate()
        try:process.wait(timeout=10)
        except subprocess.TimeoutExpired:process.kill();process.wait(timeout=10)
    process=None
sys.exit(0 if result["contract_pass"] else 1)
