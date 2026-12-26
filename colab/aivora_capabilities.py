"""GPU probes and model capability manifests for the AIVORA worker."""
from __future__ import annotations

import copy
import os
import subprocess
from typing import Any, Optional

DEFAULT_TTS_MODELS: list[str] = ["cosyvoice-2.0", "gpt-sovits"]
DEFAULT_LIPSYNC_MODELS: list[str] = ["musetalk-1.5"]
DEFAULT_VFI_MODELS: list[str] = ["rife-v4.25"]

BUILTIN_MODEL_DESCRIPTORS: list[dict[str, Any]] = [
    {
        "id": "wan2.1-vace",
        "label": "Wan2.1-VACE",
        "capability": "video",
        "supportedModes": ["first_frame", "first_last", "multimodal_ref", "inpaint"],
        "supportsReferenceImages": True,
        "maxReferenceImages": 4,
        "supportsReferenceVideo": True,
        "supportsFirstLastFrame": True,
        "supportsAudioGeneration": False,
        "supportsMultiShot": False,
        "vramTier": "12gb",
        "minVramMb": 12288,
        "commercialSafe": True,
        "licenseNote": "Apache-2.0",
    },
    {
        "id": "cosyvoice-2.0",
        "label": "CosyVoice 2.0",
        "capability": "speech",
        "supportedModes": ["tts", "zero_shot_clone", "streaming"],
        "supportsReferenceImages": False,
        "maxReferenceImages": 0,
        "supportsReferenceVideo": False,
        "supportsFirstLastFrame": False,
        "supportsAudioGeneration": True,
        "supportsMultiShot": False,
        "vramTier": "8gb",
        "minVramMb": 8192,
        "commercialSafe": True,
        "licenseNote": "Apache-2.0",
    },
    {
        "id": "gpt-sovits",
        "label": "GPT-SoVITS",
        "capability": "speech",
        "supportedModes": ["tts", "few_shot_voice_clone"],
        "supportsReferenceImages": False,
        "maxReferenceImages": 0,
        "supportsReferenceVideo": False,
        "supportsFirstLastFrame": False,
        "supportsAudioGeneration": True,
        "supportsMultiShot": False,
        "vramTier": "8gb",
        "minVramMb": 8192,
        "commercialSafe": True,
        "licenseNote": "MIT",
    },
    {
        "id": "musetalk-1.5",
        "label": "MuseTalk 1.5",
        "capability": "lipsync",
        "supportedModes": ["lipsync_2d", "bbox_isolated"],
        "supportsReferenceImages": False,
        "maxReferenceImages": 0,
        "supportsReferenceVideo": False,
        "supportsFirstLastFrame": False,
        "supportsAudioGeneration": False,
        "supportsMultiShot": False,
        "vramTier": "8gb",
        "minVramMb": 8192,
        "commercialSafe": True,
        "licenseNote": "MIT",
    },
    {
        "id": "rife-v4.25",
        "label": "RIFE v4.25",
        "capability": "video",
        "supportedModes": ["optical_bridge", "vfi"],
        "supportsReferenceImages": False,
        "maxReferenceImages": 0,
        "supportsReferenceVideo": False,
        "supportsFirstLastFrame": True,
        "supportsAudioGeneration": False,
        "supportsMultiShot": False,
        "vramTier": "8gb",
        "minVramMb": 6144,
        "commercialSafe": True,
        "licenseNote": "MIT",
    },
]

# Built-in model manifest with exact ComfyUI model subdirs and required node classes.
BUILTIN_MODEL_SPECS: dict[str, dict[str, Any]] = {
    "flux-schnell": {
        "kind": "image",
        "workflow": "flux-schnell.json",
        "weights": [
            ("checkpoints", "flux1-schnell-fp8.safetensors"),
        ],
        "required_nodes": [
            "CheckpointLoaderSimple",
            "CLIPTextEncode",
            "EmptySD3LatentImage",
            "KSampler",
            "VAEDecode",
            "SaveImage",
        ],
    },
    "wan2.2-i2v-5b": {
        "kind": "video",
        "workflow": "wan2.2-i2v-5b.json",
        "weights": [
            ("diffusion_models", "wan2.2_ti2v_5B_fp16.safetensors"),
            ("text_encoders", "umt5_xxl_fp8_e4m3fn_scaled.safetensors"),
            ("vae", "wan2.2_vae.safetensors"),
        ],
        "required_nodes": [
            "UNETLoader",
            "CLIPLoader",
            "VAELoader",
            "CLIPTextEncode",
            "LoadImage",
            "Wan22ImageToVideoLatent",
            "ModelSamplingSD3",
            "KSampler",
            "VAEDecode",
            "VHS_VideoCombine",
        ],
    },
}

def detect_gpu_name() -> str:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"],
            stderr=subprocess.DEVNULL,
            timeout=5,
        )
        line = out.decode("utf-8", errors="ignore").strip().splitlines()[0]
        if line:
            return line
    except Exception:
        pass
    return "GPU Worker"


def detect_vram_mb(override_mb: Optional[int] = None) -> Optional[int]:
    if override_mb is not None:
        return max(0, int(override_mb))
    env_val = os.environ.get("AIVORA_VRAM_MB", "").strip()
    if env_val:
        try:
            return max(0, int(float(env_val)))
        except ValueError:
            pass
    try:
        import torch  # type: ignore

        cuda = getattr(torch, "cuda", None)
        if cuda is not None and cuda.is_available():
            props = cuda.get_device_properties(0)
            total_bytes = getattr(props, "total_memory", 0)
            if total_bytes and total_bytes > 0:
                return int(total_bytes // (1024 * 1024))
    except Exception:
        pass
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"],
            stderr=subprocess.DEVNULL,
            timeout=5,
        )
        line = out.decode("utf-8", errors="ignore").strip().splitlines()[0].strip()
        if line:
            return max(0, int(float(line)))
    except Exception:
        pass
    return None


def classify_vram_tier(vram_mb: Optional[int]) -> str:
    if vram_mb is not None and vram_mb >= 22000:
        return "24gb"
    if vram_mb is not None and vram_mb >= 11000:
        return "12gb"
    return "8gb"


def _parse_csv_env(name: str, default: list[str]) -> list[str]:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return list(default)
    return [item.strip() for item in raw.split(",") if item.strip()]


def _parse_bool_env(name: str, default: bool) -> bool:
    raw = os.environ.get(name, "").strip().lower()
    if not raw:
        return default
    if raw in ("0", "false", "no", "off"):
        return False
    if raw in ("1", "true", "yes", "on"):
        return True
    return default


def build_worker_capabilities_v2(
    ready_models: Optional[list[str]] = None,
    *,
    vram_mb_override: Optional[int] = None,
    tts_models: Optional[list[str]] = None,
    lipsync_models: Optional[list[str]] = None,
    supports_optical_bridge: Optional[bool] = None,
    model_descriptors: Optional[list[dict[str, Any]]] = None,
) -> dict[str, Any]:
    vram_mb = detect_vram_mb(override_mb=vram_mb_override)
    vram_tier = classify_vram_tier(vram_mb)
    resolved_tts = list(tts_models) if tts_models is not None else _parse_csv_env("AIVORA_TTS_MODELS", DEFAULT_TTS_MODELS)
    resolved_lipsync = (
        list(lipsync_models)
        if lipsync_models is not None
        else _parse_csv_env("AIVORA_LIPSYNC_MODELS", DEFAULT_LIPSYNC_MODELS)
    )
    resolved_optical = (
        supports_optical_bridge
        if supports_optical_bridge is not None
        else _parse_bool_env("AIVORA_OPTICAL_BRIDGE", True)
    )
    descriptors = copy.deepcopy(model_descriptors if model_descriptors is not None else BUILTIN_MODEL_DESCRIPTORS)

    # Include ready ComfyUI workflow models if not already listed in descriptors.
    seen_ids = {str(d.get("id")) for d in descriptors if isinstance(d, dict) and d.get("id")}
    for mid in ready_models or []:
        if mid in seen_ids:
            continue
        spec = BUILTIN_MODEL_SPECS.get(mid)
        kind = spec["kind"] if spec else "video"
        descriptors.append(
            {
                "id": mid,
                "label": mid,
                "capability": "image" if kind == "image" else "video",
                "supportedModes": ["first_frame"] if kind == "video" else ["text2img"],
                "supportsReferenceImages": False,
                "maxReferenceImages": 0,
                "supportsReferenceVideo": False,
                "supportsFirstLastFrame": False,
                "supportsAudioGeneration": False,
                "supportsMultiShot": False,
                "vramTier": "8gb" if mid == "flux-schnell" else "12gb",
                "minVramMb": 8192 if mid == "flux-schnell" else 12288,
                "commercialSafe": True,
            }
        )
        seen_ids.add(mid)

    ref_images = any(bool(d.get("supportsReferenceImages")) for d in descriptors if isinstance(d, dict))
    ref_video = any(bool(d.get("supportsReferenceVideo")) for d in descriptors if isinstance(d, dict))

    return {
        "version": "aivora-worker-capabilities-v2",
        "referenceImages": ref_images,
        "referenceVideo": ref_video,
        "ttsModels": resolved_tts,
        "lipsyncModels": resolved_lipsync,
        "vramMb": vram_mb,
        "vramTier": vram_tier,
        "supportsOpticalBridge": resolved_optical,
        "modelDescriptors": descriptors,
    }
