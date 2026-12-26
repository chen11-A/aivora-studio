"""ComfyUI graph validation, expansion and output extraction."""
from __future__ import annotations

import copy
import json
import secrets
from pathlib import Path
from typing import Any, Optional

# ComfyUI accepts alias directories for diffusion models and text encoders.
SUBDIR_ALIASES: dict[str, tuple[str, ...]] = {
    "checkpoints": ("checkpoints",),
    "diffusion_models": ("diffusion_models", "unet"),
    "unet": ("diffusion_models", "unet"),
    "text_encoders": ("text_encoders", "clip"),
    "clip": ("text_encoders", "clip"),
    "vae": ("vae",),
    "loras": ("loras",),
}

# Loader node input field -> ComfyUI models subdirectory mapping for custom workflow inspection.
LOADER_WEIGHT_INPUTS: dict[str, list[tuple[str, str]]] = {
    "CheckpointLoaderSimple": [("ckpt_name", "checkpoints")],
    "UNETLoader": [("unet_name", "diffusion_models")],
    "UnetLoaderGGUF": [("unet_name", "diffusion_models")],
    "CLIPLoader": [("clip_name", "text_encoders")],
    "DualCLIPLoader": [("clip_name1", "text_encoders"), ("clip_name2", "text_encoders")],
    "VAELoader": [("vae_name", "vae")],
    "LoraLoader": [("lora_name", "loras")],
}

def safe_workflow_filename(model_id: str) -> str:
    safe_name = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in model_id)
    return f"{safe_name}.json"


def weight_file_ready(models_dir: Path, subdir: str, filename: str) -> bool:
    """Checks that a weight file (or symlink target) exists and is non-empty."""
    candidates = SUBDIR_ALIASES.get(subdir, (subdir,))
    for folder in candidates:
        candidate = models_dir / folder / filename
        try:
            if candidate.is_file() and candidate.stat().st_size > 0:
                return True
        except OSError:
            continue
    return False


def parse_workflow_json(path: Path) -> tuple[Optional[dict[str, Any]], Optional[str]]:
    if not path.is_file():
        return None, f"缺少工作流模板: {path.name}"
    try:
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw)
    except Exception as exc:
        return None, f"工作流 JSON 解析失败 ({path.name}): {exc}"
    if not isinstance(data, dict) or not data:
        return None, f"工作流 JSON 为空或结构无效 ({path.name})"
    for node_id, node in data.items():
        if not isinstance(node, dict) or not isinstance(node.get("class_type"), str):
            return None, f"工作流节点 {node_id} 缺少 class_type ({path.name})"
    return data, None


def extract_workflow_weights_and_nodes(graph: dict[str, Any]) -> tuple[list[tuple[str, str]], set[str]]:
    weights: list[tuple[str, str]] = []
    seen_weights: set[tuple[str, str]] = set()
    node_types: set[str] = set()
    for node in graph.values():
        if not isinstance(node, dict):
            continue
        cls_type = node.get("class_type")
        if isinstance(cls_type, str):
            node_types.add(cls_type)
            inputs = node.get("inputs") or {}
            if isinstance(inputs, dict) and cls_type in LOADER_WEIGHT_INPUTS:
                for field_name, subdir in LOADER_WEIGHT_INPUTS[cls_type]:
                    val = inputs.get(field_name)
                    if isinstance(val, str) and val.strip() and not val.startswith("__"):
                        key = (subdir, val.strip())
                        if key not in seen_weights:
                            seen_weights.add(key)
                            weights.append(key)
    return weights, node_types


def workflow_uses_ref_image(graph: dict[str, Any]) -> bool:
    return "__REF_IMAGE__" in json.dumps(graph, ensure_ascii=False)


def resolve_image_dimensions(aspect_ratio: str) -> tuple[int, int]:
    return (768, 1344) if aspect_ratio == "9:16" else (1344, 768)


def resolve_video_dimensions(model_id: str, aspect_ratio: str) -> tuple[int, int]:
    # Wan 2.2 TI2V-5B VAE requires height & width divisible by 32 (704, not 720).
    if model_id.startswith("wan2.2"):
        return (704, 1280) if aspect_ratio == "9:16" else (1280, 704)
    return (720, 1280) if aspect_ratio == "9:16" else (1280, 720)


def compute_video_num_frames(duration_sec: float, fps: int = 24) -> int:
    # Wan 2.2 temporal VAE requires frame length == 4k + 1 (e.g., 49, 73, 97, 121).
    val = float(duration_sec) if duration_sec and duration_sec > 0 else 5.0
    clamped_sec = max(1.0, min(val, 5.0))
    raw_frames = max(25, min(int(round(clamped_sec * fps)) + 1, 121))
    return ((raw_frames - 1) // 4) * 4 + 1


def _substitute_value(val: Any, exact_map: dict[str, Any], str_map: dict[str, str]) -> Any:
    if isinstance(val, str):
        if val in exact_map:
            return exact_map[val]
        out = val
        for placeholder, replacement in str_map.items():
            if placeholder in out:
                out = out.replace(placeholder, replacement)
        return out
    if isinstance(val, list):
        return [_substitute_value(item, exact_map, str_map) for item in val]
    if isinstance(val, dict):
        return {k: _substitute_value(v, exact_map, str_map) for k, v in val.items()}
    return val


def render_workflow_graph(
    graph_template: dict[str, Any],
    *,
    prompt: str,
    negative_prompt: str,
    width: int,
    height: int,
    ref_filename: Optional[str],
    duration_sec: float,
    seed: Optional[int] = None,
) -> dict[str, Any]:
    """Deep-copies a ComfyUI API workflow dict and substitutes typed placeholders safely."""
    resolved_seed = seed if seed is not None else secrets.randbelow(2**31 - 1)
    num_frames = compute_video_num_frames(duration_sec)

    graph = copy.deepcopy(graph_template)

    # If no reference image was provided (T2V fallback), cleanly detach LoadImage("__REF_IMAGE__")
    # nodes so Wan22ImageToVideoLatent runs in text-to-video mode without failing on empty filename.
    if not ref_filename:
        ref_loader_ids: set[str] = set()
        for node_id, node in list(graph.items()):
            if (
                isinstance(node, dict)
                and node.get("class_type") == "LoadImage"
                and isinstance(node.get("inputs"), dict)
                and node["inputs"].get("image") == "__REF_IMAGE__"
            ):
                ref_loader_ids.add(node_id)
        if ref_loader_ids:
            for node_id in ref_loader_ids:
                del graph[node_id]
            for node in graph.values():
                inputs = node.get("inputs") if isinstance(node, dict) else None
                if not isinstance(inputs, dict):
                    continue
                for input_key, input_val in list(inputs.items()):
                    if (
                        isinstance(input_val, list)
                        and len(input_val) >= 1
                        and str(input_val[0]) in ref_loader_ids
                    ):
                        del inputs[input_key]

    exact_map: dict[str, Any] = {
        "__PROMPT__": prompt,
        "__NEGATIVE_PROMPT__": negative_prompt or "",
        "__WIDTH__": int(width),
        "__HEIGHT__": int(height),
        "__DURATION_SEC__": int(round(duration_sec)),
        "__NUM_FRAMES__": int(num_frames),
        "__SEED__": int(resolved_seed),
        "__REF_IMAGE__": ref_filename or "",
    }
    str_map: dict[str, str] = {k: str(v) for k, v in exact_map.items()}
    return _substitute_value(graph, exact_map, str_map)


def extract_media_from_entry(entry: dict[str, Any], media_type: str) -> Optional[dict[str, str]]:
    outputs = entry.get("outputs") or {}
    buckets = ("images",) if media_type == "image" else ("gifs", "videos", "images")
    for node_out in outputs.values():
        if not isinstance(node_out, dict):
            continue
        for bucket in buckets:
            items = node_out.get(bucket) or []
            if not isinstance(items, list):
                continue
            # Scan in reverse so VHS_VideoCombine's final encoded video wins over metadata PNGs.
            for item in reversed(items):
                if not isinstance(item, dict) or not item.get("filename"):
                    continue
                fname = str(item["filename"])
                if media_type == "video" and not fname.lower().endswith((".mp4", ".webm", ".mov")):
                    continue
                if media_type == "image" and not fname.lower().endswith((".png", ".jpg", ".jpeg", ".webp")):
                    continue
                return {
                    "filename": fname,
                    "subfolder": str(item.get("subfolder", "")),
                    "type": str(item.get("type", "output")),
                }
    return None


def extract_entry_error(entry: dict[str, Any]) -> Optional[str]:
    status_obj = entry.get("status")
    if isinstance(status_obj, dict) and status_obj.get("status_str") == "error":
        messages = status_obj.get("messages") or []
        detail = f"ComfyUI workflow execution error: {messages}" if messages else "ComfyUI workflow execution error"
        return detail[:300]
    return None
