"""Request schemas and dry-run helpers. The worker owns auth and configuration."""
from __future__ import annotations

import base64
import io
import wave
from typing import Any, Optional

from fastapi import HTTPException
from pydantic import BaseModel

class ImageGenRequest(BaseModel):
    model: str = "flux-schnell"
    prompt: str
    negative_prompt: str = ""
    aspect_ratio: str = "16:9"
    reference_image_base64: Optional[str] = None

    class Config:
        extra = "forbid"


class VideoSubmitRequest(BaseModel):
    model: str = "wan2.2-i2v-5b"
    prompt: str
    negative_prompt: str = ""
    duration_sec: float = 5.0
    aspect_ratio: str = "16:9"
    image_base64: Optional[str] = None

    class Config:
        extra = "forbid"


class TtsGenerateRequest(BaseModel):
    model: str = "cosyvoice-2.0"
    text: str
    voice_id: Optional[str] = None
    reference_audio_base64: Optional[str] = None
    reference_text: Optional[str] = None
    language: str = "zh"
    speed: float = 1.0
    mock: bool = True
    require_real_weights: bool = False

    class Config:
        extra = "forbid"


class LipsyncRunRequest(BaseModel):
    model: str = "musetalk-1.5"
    video_base64: Optional[str] = None
    image_base64: Optional[str] = None
    audio_base64: str
    bbox: Optional[list[int]] = None
    bbox_shift: int = 0
    isolate_face_bbox: bool = True
    mock: bool = True
    require_real_weights: bool = False

    class Config:
        extra = "forbid"


class VfiBridgeRequest(BaseModel):
    model: str = "rife-v4.25"
    first_frame_base64: str
    last_frame_base64: str
    num_frames: int = 16
    fps: int = 24
    scale: float = 1.0
    mock: bool = True
    require_real_weights: bool = False

    class Config:
        extra = "forbid"


def _build_silent_wav_bytes(duration_sec: float = 0.4, sample_rate: int = 16000) -> bytes:
    frames = max(1600, min(int(round(duration_sec * sample_rate)), sample_rate * 5))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(b"\x00\x00" * frames)
    return buf.getvalue()


def _build_placeholder_mp4_b64() -> str:
    # Minimal mock placeholder payload clearly tagged as dry-run (never claims real weights loaded).
    return base64.b64encode(b"AIVORA_MOCK_DRY_RUN_VIDEO_PLACEHOLDER").decode("ascii")


def generate_tts(req: TtsGenerateRequest, validate_safe_id, _has_auxiliary_weights, allowed_models: set[str]) -> dict[str, Any]:
    safe_model = validate_safe_id(req.model, "model")
    if safe_model not in allowed_models:
        raise HTTPException(status_code=400, detail=f"不支持的 TTS 模型: {safe_model}")
    if not req.text or not req.text.strip():
        raise HTTPException(status_code=400, detail="TTS 文本不能为空")
    weights_loaded = (not req.mock) and _has_auxiliary_weights("tts", safe_model)
    if req.require_real_weights and not weights_loaded:
        raise HTTPException(status_code=400, detail=f"TTS 模型 {safe_model} 权重未就绪（mock/dry-run 不可替代实机权重）")
    est_duration = max(0.4, min(len(req.text.strip()) * 0.12 / max(0.5, req.speed), 30.0))
    wav_b64 = base64.b64encode(_build_silent_wav_bytes(duration_sec=0.4)).decode("ascii")
    return {
        "ok": True,
        "mode": "dry_run_mock",
        "weights_loaded": False,
        "model": safe_model,
        "voice_id": req.voice_id,
        "language": req.language,
        "duration_sec": round(est_duration, 2),
        "mime": "audio/wav",
        "audio_base64": wav_b64,
        "message": "未检测到真实 TTS 权重或处于 mock 模式，已返回可控干跑占位音频（未加载真实大模型）。",
    }


def run_lipsync(req: LipsyncRunRequest, validate_safe_id, _has_auxiliary_weights, allowed_models: set[str]) -> dict[str, Any]:
    safe_model = validate_safe_id(req.model, "model")
    if safe_model not in allowed_models:
        raise HTTPException(status_code=400, detail=f"不支持的口型同步模型: {safe_model}")
    if not (req.video_base64 and req.video_base64.strip()) and not (req.image_base64 and req.image_base64.strip()):
        raise HTTPException(status_code=400, detail="必须提供 video_base64 或 image_base64")
    if not req.audio_base64 or not req.audio_base64.strip():
        raise HTTPException(status_code=400, detail="必须提供 audio_base64")
    if req.bbox is not None:
        if len(req.bbox) != 4 or req.bbox[0] < 0 or req.bbox[1] < 0 or req.bbox[2] <= req.bbox[0] or req.bbox[3] <= req.bbox[1]:
            raise HTTPException(status_code=400, detail="bbox 必须是有效的 [x1, y1, x2, y2] 坐标")
    weights_loaded = (not req.mock) and _has_auxiliary_weights("lipsync", safe_model)
    if req.require_real_weights and not weights_loaded:
        raise HTTPException(status_code=400, detail=f"口型模型 {safe_model} 权重未就绪（mock/dry-run 不可替代实机权重）")
    return {
        "ok": True,
        "mode": "dry_run_mock",
        "weights_loaded": False,
        "model": safe_model,
        "bbox": req.bbox,
        "bbox_shift": req.bbox_shift,
        "isolate_face_bbox": req.isolate_face_bbox,
        "mime": "video/mp4",
        "video_base64": _build_placeholder_mp4_b64(),
        "message": "未检测到真实 MuseTalk 权重或处于 mock 模式，已返回可控干跑占位响应（未加载真实大模型）。",
    }


def bridge_vfi(req: VfiBridgeRequest, validate_safe_id, _has_auxiliary_weights, allowed_models: set[str]) -> dict[str, Any]:
    safe_model = validate_safe_id(req.model, "model")
    if safe_model not in allowed_models:
        raise HTTPException(status_code=400, detail=f"不支持的补帧/光流过渡模型: {safe_model}")
    if not req.first_frame_base64.strip() or not req.last_frame_base64.strip():
        raise HTTPException(status_code=400, detail="必须提供 first_frame_base64 和 last_frame_base64")
    if req.num_frames < 2 or req.num_frames > 240 or req.fps < 1 or req.fps > 120:
        raise HTTPException(status_code=400, detail="num_frames 或 fps 参数超出允许范围")
    weights_loaded = (not req.mock) and _has_auxiliary_weights("vfi", safe_model)
    if req.require_real_weights and not weights_loaded:
        raise HTTPException(status_code=400, detail=f"VFI 模型 {safe_model} 权重未就绪（mock/dry-run 不可替代实机权重）")
    return {
        "ok": True,
        "mode": "dry_run_mock",
        "weights_loaded": False,
        "model": safe_model,
        "num_frames": req.num_frames,
        "fps": req.fps,
        "scale": req.scale,
        "optical_bridge": True,
        "mime": "video/mp4",
        "video_base64": _build_placeholder_mp4_b64(),
        "message": "未检测到真实 RIFE 权重或处于 mock 模式，已返回可控干跑占位光流过渡响应（未加载真实大模型）。",
    }
