#!/usr/bin/env python3
"""Independent optional native receiver probe. No guessed coordinates or fallback
importer. Actual GUI actions come from accessible controls; unexpected UI fails.
Kdenlive v25.08.3 source:
  src/kdenliveui.rc / mainwindow.cpp: File -> OpenTimelineIO Import
  src/otio/otioimport.cpp: QFileDialog title "OpenTimelineIO Import"
  src/project/projectmanager.cpp: File -> Save As -> native QFileDialog
https://github.com/KDE/kdenlive/tree/v25.08.3/src
"""
import array
import hashlib
import json
import math
import os
from pathlib import Path
import re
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
    return (node.name or "").replace("&", "").replace("…", "...").strip().casefold()


def app():
    desktop = pyatspi.Registry.getDesktop(0)
    return next((child for child in desktop if "kdenlive" in label(child)), None)


def visible(root, predicate):
    return [n for n in walk(root) if state(n, pyatspi.STATE_SHOWING) and predicate(n)]


def unique(root, predicate):
    nodes = visible(root, predicate)
    return nodes[0] if len(nodes) == 1 else None


def click(node):
    # Actual accessible component geometry, not assumed screen coordinates.
    rect = node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
    require(rect.width > 0 and rect.height > 0 and rect.x >= 0 and rect.y >= 0, "Accessible control is not on screen")
    x, y = rect.x + rect.width // 2, rect.y + rect.height // 2
    command("xdotool", "mousemove", x, y, "click", 1)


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


def open_menu(item):
    menu = wait("visible File menu", lambda: unique(app(), lambda n: label(n) == "file" and n.getRoleName() == "menu") if app() else None)
    click(menu)
    match = wait("visible File menu action " + item, lambda: unique(app(), lambda n: label(n).split("\t")[0] == item))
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


def check_project(manifest):
    root = ET.parse(project).getroot()
    profile = root.find("profile")
    require(profile is not None and int(profile.attrib["frame_rate_num"]) == 30 * int(profile.attrib["frame_rate_den"]), "Native profile changed project frame rate")
    require(int(profile.attrib["width"]) == 64 and int(profile.attrib["height"]) == 36, "Native profile changed fixture dimensions")
    expected = {(package / m["path"]).resolve(): m["assetId"] for m in manifest["media"]}
    media = {}
    base = Path(root.get("root", project.parent))
    for node in root:
        if node.tag not in ("producer", "chain"):
            continue
        prop = node.find("./property[@name='resource']")
        if prop is None or not prop.text:
            continue
        text = prop.text
        path = Path(unquote(urlparse(text).path)) if text.startswith("file:") else Path(text)
        path = (base / path if not path.is_absolute() else path).resolve()
        if path in expected:
            require(path.is_file(), "Native resource missing: " + str(path))
            media[node.attrib["id"]] = expected[path]
    require(set(media.values()) == {"v1", "v2", "a1"}, "Native project did not relink all three original package assets")
    rows = []
    for playlist in root.findall("playlist"):
        cursor, entries = 0, []
        for child in playlist:
            if child.tag == "blank":
                cursor += frame(child.attrib.get("length"))
            if child.tag == "entry":
                if "in" not in child.attrib or "out" not in child.attrib:
                    # Bin playlist is not a timeline and can omit in/out.
                    continue
                start = frame(child.attrib.get("in"))
                length = frame(child.attrib.get("out")) - start + 1
                entries.append({"asset": media.get(child.attrib.get("producer")), "at": cursor, "in": start, "length": length})
                cursor += length
        if entries:
            rows.append({"id": playlist.attrib.get("id"), "entries": entries})
    (evidence / "native-playlists.json").write_text(json.dumps(rows, indent=2), encoding="utf-8")
    video = [{"asset": asset, "at": index * 30, "in": source, "length": 30}
             for index, (asset, source) in enumerate([("v1", 15), ("v2", 15), ("v1", 30)])]
    require(any(row["entries"] == video for row in rows), "Native timeline video cuts/ranges differ; see native-playlists.json")
    # A 30 fps receiving timeline cannot represent a 0.75s clip exactly: half
    # frame source boundaries may round. Report actual XML; allow at most 1 frame.
    audios = [e for row in rows for e in row["entries"] if e["asset"] == "a1"]
    require(any(e["at"] == 15 and abs(e["in"] - 7.5) <= 1 and abs(e["length"] - 22.5) <= 1 for e in audios),
            "Native audio marker gap/source range changed by more than one frame")


def check_render():
    raw = json.loads(command("ffprobe", "-v", "error", "-count_frames", "-show_streams", "-show_format", "-of", "json", rendered))
    (evidence / "render-probe.json").write_text(json.dumps(raw, indent=2), encoding="utf-8")
    video = next(s for s in raw["streams"] if s["codec_type"] == "video")
    require(video["r_frame_rate"] == "30/1" and int(video["nb_read_frames"]) == 90, "Rendered output is not 90 decoded CFR frames at 30 fps")
    require(video["width"] == 64 and video["height"] == 36, "Rendered output dimensions changed")
    require(any(s["codec_type"] == "audio" for s in raw["streams"]), "Rendered output has no audio")
    pixels = command("ffmpeg", "-v", "error", "-i", rendered, "-map", "0:v:0", "-pix_fmt", "rgb24", "-f", "rawvideo", "-threads", "1", "-")
    frame_size = 64 * 36 * 3
    require(len(pixels) == frame_size * 90, "Actual video frame decode length differs")
    require(all(sum(pixels[i * frame_size:(i + 1) * frame_size]) / frame_size > 8 for i in [0, 29, 30, 59, 60, 89]), "Unexpected black frame near cut")
    pcm = array.array("f", command("ffmpeg", "-v", "error", "-i", rendered, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"))
    def segment(center):
        i = round((center - .05) * 48000)
        samples = pcm[i:i + 4800]
        require(len(samples) == 4800, "Incomplete audio marker window")
        rms = math.sqrt(sum(x * x for x in samples) / len(samples))
        def amplitude(frequency):
            return 2 * abs(sum(x * complex(math.cos(2*math.pi*frequency*j/48000), -math.sin(2*math.pi*frequency*j/48000)) for j,x in enumerate(samples))) / len(samples)
        return {"rms": rms, "amplitude800": amplitude(800), "amplitude1000": amplitude(1000)}
    windows = {str(center): segment(center) for center in [.25, .70, 1.10, 1.65, 2.65]}
    (evidence / "render-audio-windows.json").write_text(json.dumps(windows, indent=2), encoding="utf-8")
    for center in [".70", "1.10"]:
        window = windows[str(float(center))]
        require(window["amplitude800"] > .02 and window["amplitude1000"] < window["amplitude800"] / 5, "Actual independent 800Hz audio marker lost/mixed with source audio")
    for center in [.25, 1.65, 2.65]:
        require(windows[str(center)]["rms"] < .015, "Unexpected audio outside marker interval")


def hashes():
    return {str(path.relative_to(package)): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in package.rglob("*") if path.is_file()}


try:
    stage = "fixture"
    manifest = json.loads((package / "manifest.json").read_text(encoding="utf-8"))
    original_hashes = hashes()
    require(len(manifest["media"]) == 3 and manifest["plan"]["totalFrames"] == 90, "Unexpected synthetic fixture")
    for media in manifest["media"]:
        require(original_hashes[media["path"]] == media["sha256"], "Package media changed before receiver")
    require(original_hashes["timeline.otio"] == manifest["timelineSha256"], "Package timeline changed before receiver")
    require(not (evidence.parent / "otio-original").exists(), "Original path still accessible")
    stage = "launch"
    version = command(appimage, "--version").decode(errors="replace").strip()
    (evidence / "version.txt").write_text(version, encoding="utf-8")
    require("25.08.3" in version, "Unexpected portable Kdenlive version: " + version)
    with (evidence / "gui.log").open("wb") as log:
        process = subprocess.Popen([str(appimage), "--config", "receiver-kdenliverc"], stdout=log, stderr=subprocess.STDOUT)
        wait("Kdenlive AT-SPI registration", app)
        stage = "native GUI File > OpenTimelineIO Import"
        open_menu("opentimelineio import...")
        dialog = wait("native OpenTimelineIO Import file dialog", lambda: unique(app(), lambda n: label(n) == "opentimelineio import"))
        enter_file(dialog, package / "timeline.otio", "open")
        stage = "native import completion"
        def no_import_modal():
            return not visible(app(), lambda n: n.getRoleName() in ("dialog", "alert") and state(n, pyatspi.STATE_MODAL))
        time.sleep(1)
        wait("native import dialogs closed", no_import_modal, timeout=90)
        screenshot("after-import")
        stage = "native GUI Save As"
        open_menu("save as...")
        def save_dialog():
            return unique(app(), lambda n: n.getRoleName() in ("dialog", "file chooser") and any(label(c) == "save" for c in visible(n, lambda c: c.getRoleName() == "push button")))
        dialog = wait("native Save As file dialog", save_dialog)
        enter_file(dialog, project, "save")
        wait("native .kdenlive saved", lambda: project.is_file() and project.stat().st_size > 1000)
        screenshot("after-save")
        stage = "native saved timeline XML"
        check_project(manifest)
        stage = "native reopen"
        command("xdotool", "key", "ctrl+q")
        process.wait(timeout=25)
        require(process.returncode == 0, "Native editor did not close after save")
        process = None
    stage = "native CLI reopen and render"
    with (evidence / "native-render.log").open("wb") as log:
        result = subprocess.run([str(appimage), "--config", "receiver-kdenliverc", "--render", str(project), str(rendered)],
                                stdout=log, stderr=subprocess.STDOUT, timeout=180)
    require(result.returncode == 0 and rendered.is_file(), "Native render/reopen failed: " + str(result.returncode))
    stage = "decoded render evidence"
    check_render()
    require(hashes() == original_hashes, "Receiver altered original exported package")
    (evidence / "result.json").write_text(json.dumps({"status": "passed", "client": version, "native_gui_import": True,
        "native_save_reopen_render": True, "audio_boundary_limit": "one receiving video frame; not sample-exact",
        "interactive_cut_edit": "not tested", "creative_quality": "not tested"}, indent=2), encoding="utf-8")
except BaseException as err:
    (evidence / "result.json").write_text(json.dumps({"status": "failed", "stage": stage, "error": str(err)}, indent=2), encoding="utf-8")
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
