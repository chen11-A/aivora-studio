#!/usr/bin/env python3
"""Actual Kdenlive 26.12.0 GUI receiver of the explicit production API candidate.
Synthetic video only; the package is emitted by exportKdenliveExactVideoPackage,
not rewritten by this receiver harness.
The File menu and import dialog are verified against the exact client release.
https://github.com/KDE/kdenlive/blob/v26.12.0/src/otio/otioimport.cpp
No simulated imports, no direct MLT timeline construction. The final output
must decode every frame ID in order, not just the XML ranges."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import traceback
from urllib.parse import unquote, urlparse
import xml.etree.ElementTree as ET

import pyatspi

appimage = Path(sys.argv[1]).resolve(strict=True)
evidence = Path(sys.argv[2]).resolve(strict=True)
package = evidence / "relocated # 中文"
project = evidence / "received.kdenlive"
rendered = evidence / "received.mp4"
stage = "initialization"
process = None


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


def frame(value, fps=30):
    if value is None:
        raise ValueError("missing MLT frame/time")
    if re.fullmatch(r"\d+", value):
        return int(value)
    if re.fullmatch(r"\d+:\d+:\d+:\d+", value):
        h, m, s, f = map(int, value.split(":"))
        return (h * 3600 + m * 60 + s) * fps + f
    h, m, s = value.replace(",", ".").split(":")
    return round((int(h) * 3600 + int(m) * 60 + float(s)) * fps)


def check_project(manifest, native_path=project, evidence_name="native-playlists.json", last_length=30):
    root = ET.parse(native_path).getroot()
    profile = root.find("profile")
    require(profile is not None, "Native document has no MLT profile")
    expected = {(package / m["path"]).resolve(): m["assetId"] for m in manifest["media"]}
    media = {}
    base = Path(root.get("root", native_path.parent))
    for node in root:
        if node.tag not in ("producer", "chain"):
            continue
        prop = node.find("./property[@name='resource']")
        if prop is None or not prop.text:
            continue
        value = prop.text
        path = Path(unquote(urlparse(value).path)) if value.startswith("file:") else Path(value)
        path = (base / path if not path.is_absolute() else path).resolve()
        if path in expected:
            require(path.is_file(), "Native resource missing: " + str(path))
            media[node.attrib["id"]] = expected[path]
    rows = []
    for playlist in root.findall("playlist"):
        cursor, entries = 0, []
        for child in playlist:
            if child.tag == "blank":
                cursor += frame(child.attrib.get("length"))
            if child.tag == "entry":
                if "in" not in child.attrib or "out" not in child.attrib:
                    continue
                start = frame(child.attrib.get("in"))
                length = frame(child.attrib.get("out")) - start + 1
                entries.append({"asset": media.get(child.attrib.get("producer")), "at": cursor, "in": start, "length": length})
                cursor += length
        if entries:
            rows.append({"id": playlist.attrib.get("id"), "entries": entries})
    (evidence / evidence_name).write_text(json.dumps({"profile": profile.attrib, "resources": media, "playlists": rows}, indent=2), encoding="utf-8")
    require(int(profile.attrib["frame_rate_num"]) == 30 * int(profile.attrib["frame_rate_den"]), "Native profile changed project frame rate")
    require(int(profile.attrib["width"]) == 1280 and int(profile.attrib["height"]) == 720, "Native profile changed fixture dimensions")
    require(set(media.values()) == {"proxy1", "proxy2", "proxy3"}, "Native project did not reference each relocated exact proxy")
    video = [{"asset": asset, "at": index * 30, "in": source, "length": last_length if index == 2 else 30}
             for index, (asset, source) in enumerate([("proxy1", 0), ("proxy2", 0), ("proxy3", 0)])]
    require(any(row["entries"] == video for row in rows), "Native timeline video cuts/ranges differ; see " + evidence_name)
    return True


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

def source_check(manifest):
    results = {}
    for asset in manifest["media"]:
        path = package / asset["path"]
        raw = probe(path)
        video = next(s for s in raw["streams"] if s["codec_type"] == "video")
        ids, bad = decode_ids(path)
        results[asset["assetId"]] = {"probe": raw, "decoded_ids": ids, "malformed_cells": bad}
        (evidence / "source-frames.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
        require(video["r_frame_rate"] == "30/1" and len(ids) == 30 and video["width"] == 1280 and video["height"] == 720, "Source is not the same-rate/resolution baseline")
        require(not any("timecode" in (s.get("tags") or {}) or s.get("codec_tag_string") == "tmcd" for s in raw["streams"]) and "timecode" not in (raw["format"].get("tags") or {}), "Unexpected source timecode")
        expected = {"proxy1": list(range(15, 45)), "proxy2": list(range(143, 173)), "proxy3": list(range(30, 60))}
        require(ids == expected[asset["assetId"]] and not bad, "Exact proxy source is not independently decodable")


def check_render(output=rendered, prefix="render", last_length=30):
    raw = probe(output)
    video = next(s for s in raw["streams"] if s["codec_type"] == "video")
    ids, bad = decode_ids(output)
    expected = list(range(15, 45)) + list(range(143, 173)) + list(range(30, 30+last_length))
    (evidence / (prefix+"-probe.json")).write_text(json.dumps(raw, indent=2), encoding="utf-8")
    (evidence / (prefix+"-frame-ids.json")).write_text(json.dumps({"expected": expected, "actual": ids, "malformed_cells": bad}, indent=2), encoding="utf-8")
    require(video["avg_frame_rate"] == "30/1" and int(video["nb_read_frames"]) == 60+last_length, "Rendered output frame count/rate does not match the requested project edit")
    require(video["width"] == 1280 and video["height"] == 720, "Rendered output dimensions changed")
    require(not bad and ids == expected, "Native render frame IDs differ from the exact source ranges")


def hashes():
    return {str(path.relative_to(package)): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in package.rglob("*") if path.is_file()}


def close_editor():
    global process
    command("xdotool", "key", "ctrl+q")
    process.wait(timeout=30)
    require(process.returncode == 0, "Native editor did not close cleanly")
    process = None


def diagnostic_errors(errors, name, check):
    try:
        check()
        print(name, "PASS", flush=True)
    except Exception as err:
        errors.append({"check": name, "error": str(err)})
        print(name, "FAIL", err, flush=True)


def text_value(node):
    return node.queryText().getText(0, -1).strip()


def parse_duration(text):
    # Kdenlive TimecodeDisplay supports frame display or HH:MM:SS:FF.
    if re.fullmatch(r"\d+", text):
        return int(text)
    m = re.fullmatch(r"(\d+):(\d+):(\d+):(\d+)", text)
    require(m is not None, "Unrecognized timecode display: " + repr(text))
    h, minute, sec, f = map(int, m.groups())
    return (h*3600+minute*60+sec)*30+f


def field_for(dialog, name):
    # Match the actual visual form label and the editable control in its row.
    # No hardcoded screen coordinate; assert an unambiguous live field.
    label_node = unique(dialog, lambda n: n.getRoleName() == "label" and label(n).rstrip(":") == name)
    require(label_node is not None, "Duration form label not found: " + name)
    lr = label_node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
    fields = []
    for n in visible(dialog, lambda n: n.getRoleName() in ("text", "entry", "spin button") and state(n, pyatspi.STATE_EDITABLE)):
        r = n.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
        if r.width <= 0 or r.height <= 0 or r.x < lr.x+lr.width or r.y+r.height <= lr.y or r.y >= lr.y+lr.height:
            continue
        try:
            parse_duration(text_value(n))
            fields.append(n)
        except (RuntimeError, NotImplementedError, TypeError, AttributeError):
            continue
    text_fields=[f for f in fields if f.getRoleName() in ("text", "entry")]
    chosen=text_fields or fields
    require(len(chosen)==1, "Duration form control ambiguous: " + name)
    return chosen[0]


def assert_field(dialog, name, expected):
    actual = parse_duration(text_value(field_for(dialog, name)))
    require(actual == expected, f"Expected {name}={expected}, found {actual}")


def timeline_geometry():
    # Actual artifact 18263674155 shows the three clips on V1 and the
    # visible 02:00 and 02:20 ruler labels. QML clip text itself is absent
    # from AT-SPI: only the project-bin table cell has name 000003.mp4.
    # Deduplicate repeated tree visits by real desktop rectangles. No
    # fallback coordinate, no substitute click in the project bin.
    def rects(name):
        answer=set()
        for node in visible(app(), lambda n: n.getRoleName()=="label" and label(n)==name):
            r=node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
            if r.x>=0 and r.y>=0 and r.width>0 and r.height>0:
                answer.add((r.x,r.y,r.width,r.height))
        return sorted(answer)
    left,right=rects("00:00:02:00"),rects("00:00:02:20")
    if len(left)!=1 or len(right)!=1:
        return None
    a,b=left[0],right[0]
    if abs(a[1]-b[1])>4 or not 50 <= b[0]-a[0] <= 500:
        return None
    track_names={label(n) for n in visible(app(), lambda n: n.getRoleName()=="label" and
                 re.fullmatch(r"[va][0-9]+",label(n)))}
    if track_names!={"v1"}:
        return None
    v1=[r for r in rects("v1") if r[0]+r[2]<a[0] and a[1]+a[3]<r[1] and r[1]-a[1]<130]
    if len(v1)!=2:
        return None
    y0,y1=sorted(r[1]+r[3]//2 for r in v1)
    if not 12 <= y1-y0 <= 100:
        return None
    x=(a[0]+b[0])//2 # frame 70 (inside frame 60..87, including after trim)
    y=(y0+y1)//2 # midpoint of V1's upper/lower labels in its only track
    return {"ruler_60":a,"ruler_80":b,"v1_labels":v1,"right_click":(x,y)}


def open_duration_dialog(tag):
    # Exact native screenshot shows this identifiable location within V1's
    # last proxy. Kdenlive Clip.qml right-press selects it; the real dialog
    # position/source/duration checks below must prove this is the right item.
    zoom=wait("visible Fit Zoom to Project", lambda: unique(app(), lambda n: label(n)=="fit zoom to project" and n.getRoleName()=="push button"))
    click(zoom)
    geometry=wait("actual 02:00 and 02:20 ruler plus sole V1-track geometry",timeline_geometry)
    screenshot(tag+"-edit-fit-timeline")
    (evidence/(tag+"-timeline-geometry.json")).write_text(json.dumps(geometry,indent=2))
    command("xdotool","mousemove",*geometry["right_click"],"click","3")
    screenshot(tag+"-clip-context")
    edit=wait("visible Edit Duration clip context action", lambda: unique(app(), lambda n: label(n)=="edit duration" and
              n.getRoleName()=="menu item" and state(n,pyatspi.STATE_ENABLED)))
    click(edit)
    return wait("native Duration edit dialog", lambda: unique(app(), lambda n:
                n.getRoleName()=="dialog" and label(n) in ("duration","duration — kdenlive")))


def edit_duration(expected_before, requested, expected_after, tag):
    dialog=open_duration_dialog(tag)
    screenshot(tag+"-dialog-before")
    assert_field(dialog,"position",60)
    assert_field(dialog,"crop start",0)
    assert_field(dialog,"duration",expected_before)
    assert_field(dialog,"crop end",30-expected_before)
    target=field_for(dialog,"duration")
    previous=text_value(target)
    typed=(f"0000{requested//30:02d}{requested%30:02d}" if ":" in previous else str(requested))
    click(target)
    command("xdotool","key","ctrl+a")
    command("xdotool","type","--clearmodifiers",typed)
    entered=parse_duration(text_value(field_for(dialog,"duration")))
    # For a synthetic overextend attempt the already-proved same editable
    # control may refuse input immediately, clamp on focus loss, or clamp
    # when the native dialog accepts it. Record which actual path occurred;
    # the saved XML + rendered frame IDs still must not exceed 30.
    over=requested>30
    require(entered==requested or (over and entered==expected_before), f"Unexpected actual Duration after typing: {entered}")
    screenshot(tag+"-requested")
    command("xdotool","key","Tab")  # actual TimecodeDisplay editingFinished
    wait("duration after native validation", lambda: parse_duration(text_value(field_for(dialog,"duration"))) in
         ([expected_after, requested] if over else [expected_after]))
    after_focus=parse_duration(text_value(field_for(dialog,"duration")))
    assert_field(dialog,"crop start",0)
    if after_focus==expected_after:
        assert_field(dialog,"crop end",30-expected_after)
    screenshot(tag+"-validated")
    ok=unique(dialog,lambda n: label(n)=="ok" and n.getRoleName()=="push button" and state(n,pyatspi.STATE_ENABLED))
    require(ok is not None,"Native Duration OK button unavailable")
    click(ok)
    wait("Duration dialog closed",lambda: not visible(app(),lambda n: n.getRoleName()=="dialog" and label(n) in ("duration","duration — kdenlive")))
    (evidence/(tag+"-duration-result.json")).write_text(json.dumps({"position":60,"crop_start":0,"before":expected_before,
                        "requested":requested,"entered":entered,"after_focus":after_focus,"required_saved_duration":expected_after},indent=2))
    command("xdotool","key","ctrl+s")


def edit_and_render_copy(manifest):
    global process, stage
    edit_project=evidence/"edited.kdenlive"
    original_project_sha=hashlib.sha256(project.read_bytes()).hexdigest()
    original_render_sha=hashlib.sha256(rendered.read_bytes()).hexdigest()
    shutil.copy2(project,edit_project)
    for tag,before,requested,after in [("trim-inward",30,28,28),("restore",28,30,30),("reject-overextend",30,32,30)]:
        stage="native editable boundary: "+tag
        with (evidence/(tag+"-gui.log")).open("wb") as log:
            process=subprocess.Popen([str(appimage),"--no-welcome","--config","receiver-kdenliverc",str(edit_project)],stdout=log,stderr=subprocess.STDOUT)
            wait("edited project AT-SPI registration",app,timeout=70)
            wait("edited saved project window",lambda: unique(app(),lambda n:n.getRoleName()=="frame" and "edited" in label(n)),timeout=60)
            wait("edited real monitor renderer",lambda: preview_gl_ready(evidence/(tag+"-gui.log")),timeout=60)
            edit_duration(before,requested,after,tag)
            wait("actual saved edit XML",lambda:check_project(manifest,edit_project,tag+"-playlists.json",after),timeout=40)
            screenshot(tag+"-saved")
            close_editor()
        output=evidence/(tag+".mp4")
        with (evidence/(tag+"-render.log")).open("wb") as log:
            render=subprocess.run([str(appimage),"--no-welcome","--config","receiver-kdenliverc","--render",str(edit_project),str(output)],stdout=log,stderr=subprocess.STDOUT,timeout=180)
        require(render.returncode==0 and output.is_file(),"Native render of edited copy failed")
        check_render(output,tag+"-render",after)
        progress[tag.replace("-","_")+"_verified"]=True
        checkpoint()
    require(hashlib.sha256(project.read_bytes()).hexdigest()==original_project_sha and
            hashlib.sha256(rendered.read_bytes()).hexdigest()==original_render_sha,
            "Editable-copy experiment changed original native project or render")


progress = {"status": "started", "native_gui_preview_ready": False, "native_gui_import": False, "native_gui_save": False,
            "native_gui_reopen": False, "native_render_decoded": False, "audio": "not tested",
            "mixed_rate": "not tested", "source_timecode": "not tested"}
def checkpoint():
    (evidence / "result.json").write_text(json.dumps(progress, indent=2), encoding="utf-8")
    print(json.dumps(progress, ensure_ascii=False), flush=True)


try:
    stage = "fixture"
    candidate = json.loads((package / "manifest.json").read_text(encoding="utf-8"))
    original = json.loads((package / "original/manifest.json").read_text(encoding="utf-8"))
    original_hashes = hashes()
    require(candidate["schema"] == "aivora-kdenlive-exact-video-v1" and candidate["receivingClient"] == "not-tested", "Unexpected API manifest")
    require(original_hashes["original/manifest.json"] == candidate["originalManifestSha256"] and
            original_hashes["original/timeline.otio"] == original["timelineSha256"] == candidate["originalTimelineSha256"], "Original package provenance changed")
    require(len(original["media"]) == 2 and original["plan"]["totalFrames"] == 90 and len(candidate["occurrences"]) == 3, "Unexpected canonical or proxy inventory")
    for media in original["media"]:
        require(original_hashes["original/" + media["path"]] == media["sha256"], "Canonical source bytes changed")
    for p, start in zip(candidate["occurrences"], [15, 15, 30]):
        require(p["sourceInFrame"] == start and p["sourceOutFrameExclusive"] == start + 30 and
                p["frameCount"] == p["decoded"]["count"] == 30 and
                original_hashes[p["path"]] == p["sha256"] and original_hashes[p["originalPath"]] == p["originalSha256"], "Proxy provenance/bytes changed")
    require(original_hashes["timeline.otio"] == candidate["timelineSha256"], "API compatibility timeline changed")
    manifest = {"media": [{"assetId": f"proxy{i+1}", "path": p["path"]} for i, p in enumerate(candidate["occurrences"])]}
    source_check(manifest)
    stage = "launch/version"
    with (evidence / "version.log").open("wb") as log:
        result = subprocess.run([str(appimage), "--version"], stdout=log, stderr=subprocess.STDOUT, timeout=40)
    version = (evidence / "version.log").read_text(errors="replace").strip()
    print(version, flush=True)
    require(result.returncode == 0 and "26.12.0" in version, "Unexpected client version/launch: " + str(result.returncode))
    progress["client"] = version
    checkpoint()
    stage = "launch/GUI"
    with (evidence / "gui.log").open("wb") as log:
        process = subprocess.Popen([str(appimage), "--no-welcome", "--config", "receiver-kdenliverc"], stdout=log, stderr=subprocess.STDOUT)
        wait("Kdenlive AT-SPI registration", app, timeout=70)
        wait("main window File menu", find_file_menu, timeout=60)
        stage = "launch/actual OpenGL preview"
        wait("Kdenlive monitor OpenGL software-driver renderer", lambda: preview_gl_ready(evidence / "gui.log"), timeout=60)
        progress["native_gui_preview_ready"] = True
        checkpoint()
        screenshot("before-import")
        stage = "native GUI File > OpenTimelineIO Import"
        open_menu("opentimelineio import")
        # Artifact 18261610571: the exact visible AT-SPI title includes the KDE window suffix.
        dialog = wait("native OpenTimelineIO Import file dialog", lambda: unique(app(), lambda n: n.getRoleName() == "dialog" and label(n) == "opentimelineio import — kdenlive"))
        enter_file(dialog, package / "timeline.otio", "open")
        stage = "native import completion"
        def no_import_modal():
            return not visible(app(), lambda n: n.getRoleName() in ("dialog", "alert", "file chooser") and
                               (state(n, pyatspi.STATE_MODAL) or label(n) in ("importing opentimelineio", "importing opentimelineio — kdenlive", "opentimelineio import — kdenlive")))
        time.sleep(3)
        wait("native import dialogs closed", no_import_modal, timeout=90)
        screenshot("after-import")
        stage = "native GUI Save As"
        open_menu("save as")
        def save_dialog():
            return unique(app(), lambda n: n.getRoleName() in ("dialog", "file chooser") and any(label(c) == "save" for c in visible(n, lambda c: c.getRoleName() == "push button")))
        dialog = wait("native Save As file dialog", save_dialog)
        enter_file(dialog, project, "save")
        wait("native .kdenlive saved", lambda: project.is_file() and project.stat().st_size > 1000)
        screenshot("after-save")
        progress["native_gui_save"] = True
        checkpoint()
        stage = "native saved timeline XML"
        errors = []
        diagnostic_errors(errors, "XML import/ranges/profile/relink", lambda: check_project(manifest))
        progress["native_gui_import"] = not errors
        progress["checks"] = errors.copy()
        checkpoint()
        stage = "native GUI close after save"
        close_editor()
    stage = "native GUI reopen saved document"
    with (evidence / "reopen.log").open("wb") as log:
        process = subprocess.Popen([str(appimage), "--no-welcome", "--config", "receiver-kdenliverc", str(project)], stdout=log, stderr=subprocess.STDOUT)
        wait("Kdenlive reopened AT-SPI registration", app, timeout=70)
        wait("reopened main File menu", find_file_menu, timeout=60)
        wait("reopened real monitor OpenGL renderer", lambda: preview_gl_ready(evidence / "reopen.log"), timeout=60)
        wait("reopened native project titled received", lambda: unique(app(), lambda n: n.getRoleName() == "frame" and "received" in label(n)), timeout=60)
        time.sleep(2)
        wait("no modal on reopened native project", no_import_modal, timeout=60)
        screenshot("after-reopen")
        progress["native_gui_reopen"] = True
        checkpoint()
        close_editor()
    stage = "native CLI reopening saved document and rendering"
    with (evidence / "native-render.log").open("wb") as log:
        result = subprocess.run([str(appimage), "--no-welcome", "--config", "receiver-kdenliverc", "--render", str(project), str(rendered)],
                                stdout=log, stderr=subprocess.STDOUT, timeout=180)
    require(result.returncode == 0 and rendered.is_file(), "Native render/reopen failed: " + str(result.returncode))
    stage = "decoded render evidence"
    count = len(errors)
    diagnostic_errors(errors, "exact decoded source frame IDs", check_render)
    progress["native_render_decoded"] = len(errors) == count
    diagnostic_errors(errors, "original package unchanged", lambda: require(hashes() == original_hashes, "Receiver altered original exported package"))
    progress["checks"] = errors
    checkpoint()
    require(not errors, "One or more deterministic native client assertions failed")
    edit_and_render_copy(manifest)
    require(hashes() == original_hashes, "Editable-copy experiment changed original exported package")
    progress["status"] = "passed"
    checkpoint()
except BaseException as err:
    progress.update(status="failed", stage=stage, error=str(err))
    checkpoint()
    traceback.print_exc()
    diagnostics()
    raise
finally:
    if process is not None and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
