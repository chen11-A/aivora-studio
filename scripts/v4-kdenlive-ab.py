#!/usr/bin/env python3
"""Diagnostic-only variant preparation; never a production AIVORA exporter.

A = untouched canonical package from the existing real AIVORA export test.
B = third clip points at a physically separate copy of the same source bytes.
C = optional zero-in-point FFV1 frame-exact proxy per occurrence, with source
    provenance and originals retained. Only created if actual B render fails.

B/C retain original manifest.json for provenance, but their modified OTIO and
extra assets are deliberately NOT claimed to be canonical AIVORA packages.
receiver-control.json binds the exact diagnostic variant and expected result.
"""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys


def require(ok, why):
    if not ok:
        raise RuntimeError(why)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(*args):
    result = subprocess.run([str(a) for a in args], capture_output=True, timeout=90)
    if result.returncode != 0:
        raise RuntimeError(f"{args[0]} exited {result.returncode}: {result.stderr.decode(errors='replace')[-4000:]}")
    return result.stdout


def framemd5(path, start=None, end=None):
    args = ["ffmpeg", "-v", "error", "-i", path, "-map", "0:v:0"]
    if start is not None:
        args += ["-vf", f"trim=start_frame={start}:end_frame={end},setpts=PTS-STARTPTS"]
    args += ["-c:v", "rawvideo", "-pix_fmt", "yuv420p", "-threads", "1", "-f", "framemd5", "-"]
    lines = run(*args).decode().splitlines()
    # Raw decoded frame bytes: discard timeline PTS, compare byte size and
    # checksum for every frame, not container or compression metadata.
    return [line.split(",")[-2:] for line in lines if line and not line.startswith("#")]


def main(root, case):
    require(case in ("B", "C"), "Unknown diagnostic case")
    original = root / "relocated # 中文"
    src_timeline = json.loads((original / "timeline.otio").read_text(encoding="utf-8"))
    manifest = json.loads((original / "manifest.json").read_text(encoding="utf-8"))
    require(sha(original / "timeline.otio") == manifest["timelineSha256"], "Canonical package changed")
    src_media = {m["assetId"]: m for m in manifest["media"]}
    require(set(src_media) == {"v1", "v2"}, "Unexpected canonical inventory")
    for m in src_media.values():
        require(sha(original / m["path"]) == m["sha256"], "Canonical source bytes changed")
    case_root = root / ("case-" + case)
    variant = case_root / "relocated # 中文"
    case_root.mkdir()
    shutil.copytree(original, variant)
    timeline = deepcopy(src_timeline)
    clips = timeline["tracks"]["children"][0]["children"]
    require([c["name"] for c in clips] == ["shot1", "shot2", "repeat"], "Unexpected clip sequence")
    source_ranges = [("v1", 15, 45), ("v2", 15, 45), ("v1", 30, 60)]
    for c, (asset, start, end) in zip(clips, source_ranges):
        ref = c["media_references"]["DEFAULT_MEDIA"]
        require(ref["target_url"] == src_media[asset]["path"], "Unexpected canonical source path")
        require(c["source_range"]["start_time"] == {"OTIO_SCHEMA": "RationalTime.1", "rate": 30, "value": start}, "Unexpected source in")
        require(c["source_range"]["duration"]["rate"] == 30 and c["source_range"]["duration"]["value"] == end-start, "Unexpected source duration")
    sources = deepcopy(manifest["media"])
    ids = {"v1": list(range(90)), "v2": list(range(128, 218))}
    placements = [{"asset": asset, "at": i*30, "in": start, "length": end-start}
                  for i, (asset,start,end) in enumerate(source_ranges)]
    provenance = []
    if case == "B":
        clip = clips[2]
        m = src_media["v1"]
        alias = "media/repeat-source-identical-copy.mp4"
        shutil.copyfile(variant / m["path"], variant / alias)
        require(not (variant / alias).samefile(variant / m["path"]), "Alias must be a separate physical file")
        require(sha(variant / alias) == m["sha256"], "Alias bytes differ")
        clip["media_references"]["DEFAULT_MEDIA"]["target_url"] = alias
        # Prove the only OTIO change is this occurrence's external target.
        restored = deepcopy(timeline)
        restored["tracks"]["children"][0]["children"][2]["media_references"]["DEFAULT_MEDIA"]["target_url"] = m["path"]
        require(restored == src_timeline, "Variant B changed more than one external reference")
        alias_record = {**m, "assetId": "v1repeat", "path": alias}
        sources.append(alias_record)
        ids["v1repeat"] = list(range(90))
        placements[2]["asset"] = "v1repeat"
        provenance.append({"occurrence": "repeat", "original_asset": "v1", "original_relative_path": m["path"],
                           "original_sha256": m["sha256"], "original_source_in": 30, "duration_frames": 30,
                           "variant_relative_path": alias, "variant_sha256": sha(variant / alias),
                           "extra_bytes": (variant / alias).stat().st_size,
                           "preservation": "entire source bytes identical; extra full source copy"})
    else:
        # A separate diagnostic manifest maps the proxy paths back to the
        # original assets/ranges. The original AIVORA manifest and media
        # remain untouched in this copy (not submitted as a valid AIVORA package).
        sources = []
        ids = {}
        for i, ((asset, start, end), clip) in enumerate(zip(source_ranges, clips)):
            m = src_media[asset]
            relative = f"media/proxy-occurrence-{i+1}.mkv"
            proxy = variant / relative
            source = variant / m["path"]
            run("ffmpeg", "-v", "error", "-nostdin", "-i", source, "-map", "0:v:0",
                "-vf", f"trim=start_frame={start}:end_frame={end},setpts=PTS-STARTPTS",
                "-fps_mode", "passthrough", "-c:v", "ffv1", "-level", "3", "-pix_fmt", "yuv420p",
                "-threads", "2", "-an", proxy)
            source_md5 = framemd5(source, start, end)
            proxy_md5 = framemd5(proxy)
            require(len(source_md5) == end-start and source_md5 == proxy_md5,
                    f"Proxy {i+1} is not decoded-pixel identical to source interval")
            ref = clip["media_references"]["DEFAULT_MEDIA"]
            ref["target_url"] = relative
            ref["available_range"]["start_time"]["value"] = 0
            ref["available_range"]["duration"]["value"] = end-start
            clip["source_range"]["start_time"]["value"] = 0
            alias_id = f"proxy{i+1}"
            sources.append({"assetId": alias_id, "path": relative, "sha256": sha(proxy)})
            base = 0 if asset == "v1" else 128
            ids[alias_id] = list(range(base+start, base+end))
            placements[i]["asset"] = alias_id
            placements[i]["in"] = 0
            provenance.append({"occurrence": clip["name"], "original_asset": asset, "original_relative_path": m["path"],
                               "original_sha256": m["sha256"], "original_source_in": start, "duration_frames": end-start,
                               "variant_relative_path": relative, "variant_sha256": sha(proxy),
                               "extra_bytes": proxy.stat().st_size, "source_and_proxy_decoded_framemd5": source_md5,
                               "preservation": "FFV1 lossless decoded frame bytes verified; video-only synthetic fixture"})
    (variant / "timeline.otio").write_text(json.dumps(timeline, ensure_ascii=False, indent=2), encoding="utf-8")
    control = {"case": case, "diagnostic_only_not_canonical_aivora_package": True,
               "original_timeline_sha256": manifest["timelineSha256"],
               "original_manifest_sha256": sha(original / "manifest.json"),
               "variant_timeline_sha256": sha(variant / "timeline.otio"), "media": sources,
               "source_expected_ids": ids, "native_expected_rows": placements, "provenance": provenance,
               "original_total_media_bytes": sum((original / m["path"]).stat().st_size for m in src_media.values()),
               "extra_media_bytes": sum(p["extra_bytes"] for p in provenance)}
    (case_root / "receiver-control.json").write_text(json.dumps(control, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"case": case, "original_media_bytes": control["original_total_media_bytes"],
                      "added_media_bytes": control["extra_media_bytes"],
                      "original_timeline_sha256": control["original_timeline_sha256"],
                      "diagnostic_timeline_sha256": control["variant_timeline_sha256"]}, indent=2), flush=True)


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve(strict=True), sys.argv[2])
