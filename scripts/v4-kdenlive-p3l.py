#!/usr/bin/env python3
"""Actual Kdenlive 26.12.0 GUI receiving-client probe (synthetic video only).
The File menu and import dialog are verified against the exact client release.
https://github.com/KDE/kdenlive/blob/v26.12.0/src/otio/otioimport.cpp
No simulated imports, no direct MLT timeline construction. The final output
must decode every frame ID in order, not just the XML ranges."""
import hashlib
import json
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
expected_native_video = [{"asset": asset, "at": index * 30, "in": source, "length": 30}
                         for index, (asset, source) in enumerate([("v1", 15), ("v2", 15), ("v1", 30)])]
source_expected_ids = {"v1": list(range(90)), "v2": list(range(128, 218))}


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


def check_project(manifest):
    root = ET.parse(project).getroot()
    profile = root.find("profile")
    require(profile is not None, "Native document has no MLT profile")
    expected = {(package / m["path"]).resolve(): m["assetId"] for m in manifest["media"]}
    media = {}
    base = Path(root.get("root", project.parent))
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
    (evidence / "native-playlists.json").write_text(json.dumps({"profile": profile.attrib, "resources": media, "playlists": rows}, indent=2), encoding="utf-8")
    require(int(profile.attrib["frame_rate_num"]) == 30 * int(profile.attrib["frame_rate_den"]), "Native profile changed project frame rate")
    require(int(profile.attrib["width"]) == 1280 and int(profile.attrib["height"]) == 720, "Native profile changed fixture dimensions")
    require(set(media.values()) == {m["assetId"] for m in manifest["media"]}, "Native project did not reference each expected relocated asset")
    require(any(row["entries"] == expected_native_video for row in rows), "Native timeline video cuts/ranges differ; see native-playlists.json")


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
        require(video["r_frame_rate"] == "30/1" and len(ids) == len(source_expected_ids[asset["assetId"]]) and video["width"] == 1280 and video["height"] == 720, "Source is not the expected CFR/resolution/frame-count fixture")
        require(not any("timecode" in (s.get("tags") or {}) or s.get("codec_tag_string") == "tmcd" for s in raw["streams"]) and "timecode" not in (raw["format"].get("tags") or {}), "Unexpected source timecode")
        require(ids == source_expected_ids[asset["assetId"]] and not bad, "Frame-coded source not independently decodable")


def check_render():
    raw = probe(rendered)
    video = next(s for s in raw["streams"] if s["codec_type"] == "video")
    ids, bad = decode_ids(rendered)
    expected = list(range(15, 45)) + list(range(143, 173)) + list(range(30, 60))
    (evidence / "render-probe.json").write_text(json.dumps(raw, indent=2), encoding="utf-8")
    (evidence / "render-frame-ids.json").write_text(json.dumps({"expected": expected, "actual": ids, "malformed_cells": bad}, indent=2), encoding="utf-8")
    require(video["avg_frame_rate"] == "30/1" and int(video["nb_read_frames"]) == 90, "Rendered output is not 90 decoded frames at 30 fps")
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


progress = {"status": "started", "native_gui_preview_ready": False, "native_gui_import_submitted": False, "native_gui_import": False, "native_gui_save": False,
            "native_gui_reopen": False, "native_render_created": False, "native_render_decoded": False, "audio": "not tested",
            "mixed_rate": "not tested", "source_timecode": "not tested"}
def checkpoint():
    (evidence / "result.json").write_text(json.dumps(progress, indent=2), encoding="utf-8")
    print(json.dumps(progress, ensure_ascii=False), flush=True)


try:
    stage = "fixture"
    manifest = json.loads((package / "manifest.json").read_text(encoding="utf-8"))
    original_hashes = hashes()
    require(len(manifest["media"]) == 2 and manifest["plan"]["totalFrames"] == 90, "Unexpected synthetic fixture")
    for media in manifest["media"]:
        require(original_hashes[media["path"]] == media["sha256"], "Package media changed before receiver")
    control_path = evidence / "receiver-control.json"
    if control_path.is_file():
        # This sibling descriptor exists ONLY for diagnostic variants. The
        # production package manifest remains untouched as source provenance.
        control = json.loads(control_path.read_text(encoding="utf-8"))
        require(control["case"] in ("B", "C") and control["diagnostic_only_not_canonical_aivora_package"] is True, "Unrecognized diagnostic case")
        require(control["original_timeline_sha256"] == manifest["timelineSha256"] and control["original_manifest_sha256"] == original_hashes["manifest.json"], "Original manifest provenance mismatch")
        require(control["variant_timeline_sha256"] == original_hashes["timeline.otio"], "Diagnostic timeline bytes changed")
        for asset in control["media"]:
            require(original_hashes[asset["path"]] == asset["sha256"], "Diagnostic referenced media bytes changed")
        manifest = {**manifest, "media": control["media"]}
        expected_native_video = control["native_expected_rows"]
        source_expected_ids = control["source_expected_ids"]
        progress["case"] = control["case"]
    else:
        require(original_hashes["timeline.otio"] == manifest["timelineSha256"], "Package timeline changed before receiver")
        progress["case"] = "A"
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
        progress["native_gui_import_submitted"] = True
        checkpoint()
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
    progress["native_render_created"] = True
    checkpoint()
    stage = "decoded render evidence"
    count = len(errors)
    diagnostic_errors(errors, "exact decoded source frame IDs", check_render)
    progress["native_render_decoded"] = len(errors) == count
    diagnostic_errors(errors, "original package unchanged", lambda: require(hashes() == original_hashes, "Receiver altered original exported package"))
    progress["checks"] = errors
    checkpoint()
    require(not errors, "One or more deterministic native client assertions failed")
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
