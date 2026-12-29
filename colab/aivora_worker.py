"""AIVORA Studio ComfyUI GPU Worker Bridge.

Exposes a minimal authenticated HTTP API on top of a local or Colab ComfyUI server:
  GET  /aivora/health
  POST /aivora/images/generate
  POST /aivora/videos/submit
  GET  /aivora/videos/status/{task_id}
  GET  /aivora/videos/download/{task_id}

Truthful readiness contract:
  /aivora/health ONLY advertises models whose workflow JSON AND required weight files
  exist (non-empty) on disk AND whose workflow node class_types are actually installed
  in ComfyUI. If ComfyUI itself is unreachable, /aivora/health returns HTTP 503 with
  ok=False and models=[].

Run locally or on AutoDL/Colab:
  AIVORA_WORKER_TOKEN=<32-char-token> \
  COMFY_MODELS_DIR=/content/ComfyUI/models \
  AIVORA_WORKFLOW_DIR=/content/workflows \
  uvicorn aivora_worker:app --host 127.0.0.1 --port 8199
"""

from __future__ import annotations

import base64
import binascii
import json
import os
import re
import secrets
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Optional

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse, Response

if __package__:
    from . import aivora_capabilities as capabilities, aivora_requests as requests, aivora_workflows as workflows
else:  # uvicorn aivora_worker:app --app-dir /content
    import aivora_capabilities as capabilities
    import aivora_requests as requests
    import aivora_workflows as workflows

# Keep the public worker API stable for direct Python callers and injected ComfyUI probes.
BUILTIN_MODEL_SPECS = capabilities.BUILTIN_MODEL_SPECS
BUILTIN_MODEL_DESCRIPTORS = capabilities.BUILTIN_MODEL_DESCRIPTORS
DEFAULT_TTS_MODELS = capabilities.DEFAULT_TTS_MODELS
DEFAULT_LIPSYNC_MODELS = capabilities.DEFAULT_LIPSYNC_MODELS
DEFAULT_VFI_MODELS = capabilities.DEFAULT_VFI_MODELS
detect_gpu_name = capabilities.detect_gpu_name
detect_vram_mb = capabilities.detect_vram_mb
classify_vram_tier = capabilities.classify_vram_tier
build_worker_capabilities_v2 = capabilities.build_worker_capabilities_v2
_parse_csv_env = capabilities._parse_csv_env
ImageGenRequest = requests.ImageGenRequest
VideoSubmitRequest = requests.VideoSubmitRequest
TtsGenerateRequest = requests.TtsGenerateRequest
LipsyncRunRequest = requests.LipsyncRunRequest
VfiBridgeRequest = requests.VfiBridgeRequest
safe_workflow_filename = workflows.safe_workflow_filename
weight_file_ready = workflows.weight_file_ready
parse_workflow_json = workflows.parse_workflow_json
extract_workflow_weights_and_nodes = workflows.extract_workflow_weights_and_nodes
workflow_uses_ref_image = workflows.workflow_uses_ref_image
resolve_image_dimensions = workflows.resolve_image_dimensions
resolve_video_dimensions = workflows.resolve_video_dimensions
compute_video_num_frames = workflows.compute_video_num_frames
render_workflow_graph = workflows.render_workflow_graph
extract_media_from_entry = workflows.extract_media_from_entry
extract_entry_error = workflows.extract_entry_error

_SCRIPT_DIR = Path(__file__).resolve().parent
_DEFAULT_WORKFLOW_DIR = (
    str(_SCRIPT_DIR / "workflows") if (_SCRIPT_DIR / "workflows").is_dir() else "./workflows"
)

COMFY_URL = os.environ.get("COMFY_URL", "http://127.0.0.1:8188").rstrip("/")
WORKER_TOKEN = os.environ.get("AIVORA_WORKER_TOKEN") or secrets.token_urlsafe(24)
WORKFLOW_DIR = Path(os.environ.get("AIVORA_WORKFLOW_DIR", _DEFAULT_WORKFLOW_DIR))
COMFY_MODELS_DIR = Path(os.environ.get("COMFY_MODELS_DIR", "/content/ComfyUI/models"))

# Optional explicit allowlist filter (still strictly gated by disk weights + workflow JSON).
REQUESTED_MODELS = [
    m.strip()
    for m in os.environ.get("AIVORA_MODELS", "").split(",")
    if m.strip()
]

SAFE_IDENTIFIER_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")

app = FastAPI(title="AIVORA ComfyUI GPU Worker", version="1.9.0")


def require_bearer_token(authorization: Optional[str] = Header(default=None)) -> None:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing Bearer token")
    provided = authorization.removeprefix("Bearer ").strip()
    if not secrets.compare_digest(provided, WORKER_TOKEN):
        raise HTTPException(status_code=403, detail="Invalid Bearer token")


def validate_safe_id(value: str, label: str) -> str:
    cleaned = (value or "").strip()
    if not SAFE_IDENTIFIER_RE.match(cleaned) or cleaned in (".", "..") or ".." in cleaned:
        raise HTTPException(status_code=400, detail=f"无效的 {label}")
    return cleaned


def _has_auxiliary_weights(subdir: str, model_id: str, models_dir: Optional[Path] = None) -> bool:
    base = (models_dir or COMFY_MODELS_DIR) / subdir / model_id
    if base.is_file():
        try:
            return base.stat().st_size > 0
        except OSError:
            return False
    if base.is_dir():
        try:
            return any(p.is_file() and p.stat().st_size > 0 for p in base.rglob("*"))
        except OSError:
            return False
    return False


def comfy_request(
    method: str,
    endpoint: str,
    payload: Optional[bytes] = None,
    content_type: Optional[str] = None,
    timeout: int = 120,
) -> bytes:
    url = f"{COMFY_URL}{endpoint}"
    headers: dict[str, str] = {}
    if content_type:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(url, data=payload, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read()
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="ignore")[:300]
        raise HTTPException(status_code=502, detail=f"ComfyUI HTTP {exc.code}: {body}") from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"ComfyUI unreachable: {exc}") from exc


def fetch_comfy_installed_nodes() -> Optional[set[str]]:
    """Queries ComfyUI /object_info to verify custom/core node availability."""
    req = urllib.request.Request(f"{COMFY_URL}/object_info", method="GET")
    try:
        with urllib.request.urlopen(req, timeout=3) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            if isinstance(data, dict):
                return set(data.keys())
    except Exception:
        return None
    return None


def evaluate_model_readiness(
    model_id: str,
    workflow_dir: Path,
    models_dir: Path,
    installed_nodes: Optional[set[str]],
    *,
    require_comfy: bool = False,
) -> tuple[bool, list[str]]:
    reasons: list[str] = []
    spec = BUILTIN_MODEL_SPECS.get(model_id)
    wf_name = spec["workflow"] if spec else safe_workflow_filename(model_id)
    wf_path = workflow_dir / wf_name

    graph, wf_err = parse_workflow_json(wf_path)
    if wf_err:
        reasons.append(wf_err)

    required_weights: list[tuple[str, str]] = []
    required_nodes: set[str] = set()
    if graph is not None:
        graph_weights, graph_nodes = extract_workflow_weights_and_nodes(graph)
        required_weights.extend(graph_weights)
        required_nodes.update(graph_nodes)
    elif spec:
        required_weights.extend(spec["weights"])
        required_nodes.update(spec["required_nodes"])

    for subdir, filename in required_weights:
        if not weight_file_ready(models_dir, subdir, filename):
            reasons.append(f"缺少权重文件: {subdir}/{filename}")

    if installed_nodes is None:
        if require_comfy:
            reasons.append(f"ComfyUI 服务未就绪 ({COMFY_URL})")
    elif required_nodes:
        missing_nodes = sorted(n for n in required_nodes if n not in installed_nodes)
        if missing_nodes:
            reasons.append(f"ComfyUI 缺少节点: {', '.join(missing_nodes)}")

    return len(reasons) == 0, reasons


def discover_candidate_models(workflow_dir: Path) -> list[str]:
    candidates: list[str] = []
    seen: set[str] = set()

    def add(mid: str) -> None:
        if mid and mid not in seen:
            seen.add(mid)
            candidates.append(mid)

    if REQUESTED_MODELS:
        for mid in REQUESTED_MODELS:
            add(mid)
    else:
        for mid in BUILTIN_MODEL_SPECS:
            add(mid)
        if workflow_dir.is_dir():
            for wf in sorted(workflow_dir.glob("*.json")):
                add(wf.stem)
    return candidates


def evaluate_all_models(
    workflow_dir: Optional[Path] = None,
    models_dir: Optional[Path] = None,
    installed_nodes: Optional[set[str]] = None,
    probe_comfy: bool = True,
    require_comfy: bool = True,
) -> tuple[list[str], dict[str, list[str]], bool]:
    wf_dir = workflow_dir or WORKFLOW_DIR
    m_dir = models_dir or COMFY_MODELS_DIR
    nodes = installed_nodes
    if nodes is None and probe_comfy:
        nodes = fetch_comfy_installed_nodes()

    comfy_reachable = nodes is not None
    ready: list[str] = []
    not_ready: dict[str, list[str]] = {}
    for mid in discover_candidate_models(wf_dir):
        ok, reasons = evaluate_model_readiness(
            mid, wf_dir, m_dir, nodes, require_comfy=require_comfy
        )
        if ok:
            ready.append(mid)
        else:
            not_ready[mid] = reasons
    return ready, not_ready, comfy_reachable


def upload_image_to_comfy(image_b64: str, prefix: str = "aivora_ref") -> str:
    cleaned = (image_b64 or "").strip()
    if cleaned.startswith("data:") and "," in cleaned:
        cleaned = cleaned.split(",", 1)[1]
    try:
        raw = base64.b64decode(cleaned, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"参考图 Base64 格式无效: {exc}") from exc
    if len(raw) < 16:
        raise HTTPException(status_code=400, detail="参考图数据为空或过小")

    boundary = f"----AivoraBoundary{secrets.token_hex(8)}"
    filename = f"{prefix}_{secrets.token_hex(4)}.png"
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="image"; filename="{filename}"\r\n'
        f"Content-Type: image/png\r\n\r\n"
    ).encode("utf-8") + raw + f"\r\n--{boundary}--\r\n".encode("utf-8")
    resp = comfy_request("POST", "/upload/image", body, f"multipart/form-data; boundary={boundary}")
    data = json.loads(resp.decode("utf-8"))
    return str(data.get("name") or filename)


def ensure_model_ready_and_load_template(model_id: str) -> dict[str, Any]:
    safe_model = validate_safe_id(model_id, "model")
    installed_nodes = fetch_comfy_installed_nodes()
    ok, reasons = evaluate_model_readiness(
        safe_model, WORKFLOW_DIR, COMFY_MODELS_DIR, installed_nodes, require_comfy=True
    )
    if not ok:
        raise HTTPException(
            status_code=400,
            detail=f"模型 {safe_model} 尚未就绪：{'；'.join(reasons)}",
        )

    spec = BUILTIN_MODEL_SPECS.get(safe_model)
    wf_name = spec["workflow"] if spec else safe_workflow_filename(safe_model)
    wf_path = WORKFLOW_DIR / wf_name
    graph_template, wf_err = parse_workflow_json(wf_path)
    if wf_err or graph_template is None:
        raise HTTPException(status_code=400, detail=wf_err or f"无法加载工作流 {wf_path}")
    return graph_template


def queue_comfy_prompt(graph: dict[str, Any]) -> str:
    payload = json.dumps({"prompt": graph, "client_id": "aivora-worker"}).encode("utf-8")
    resp = comfy_request("POST", "/prompt", payload, "application/json")
    data = json.loads(resp.decode("utf-8"))
    prompt_id = data.get("prompt_id")
    if not prompt_id:
        raise HTTPException(status_code=502, detail=f"ComfyUI did not return prompt_id: {data}")
    return str(prompt_id)


def fetch_history_entry(prompt_id: str) -> Optional[dict[str, Any]]:
    safe_pid = validate_safe_id(prompt_id, "task_id")
    raw = comfy_request("GET", f"/history/{urllib.parse.quote(safe_pid, safe='')}")
    hist = json.loads(raw.decode("utf-8"))
    entry = hist.get(safe_pid)
    return entry if isinstance(entry, dict) else None


def find_history_media(prompt_id: str, media_type: str) -> Optional[dict[str, str]]:
    entry = fetch_history_entry(prompt_id)
    if not entry:
        return None
    return extract_media_from_entry(entry, media_type)


def detect_queue_state(prompt_id: str) -> Optional[str]:
    try:
        raw = comfy_request("GET", "/queue", timeout=5)
        data = json.loads(raw.decode("utf-8"))
        for item in data.get("queue_running") or []:
            if isinstance(item, list) and len(item) >= 2 and str(item[1]) == prompt_id:
                return "running"
        for item in data.get("queue_pending") or []:
            if isinstance(item, list) and len(item) >= 2 and str(item[1]) == prompt_id:
                return "queued"
        return None
    except Exception:
        return "running"


@app.get("/aivora/health", dependencies=[Depends(require_bearer_token)])
def health() -> JSONResponse:
    ready_models, not_ready, comfy_reachable = evaluate_all_models(
        probe_comfy=True, require_comfy=True
    )
    caps_v2 = build_worker_capabilities_v2(ready_models)
    payload = {
        "ok": comfy_reachable,
        "comfy_reachable": comfy_reachable,
        "gpu": detect_gpu_name(),
        "models": ready_models,
        "not_ready": not_ready,
        "comfy_url": COMFY_URL,
        "models_dir": str(COMFY_MODELS_DIR),
        "workflow_dir": str(WORKFLOW_DIR),
        "referenceImages": caps_v2["referenceImages"],
        "referenceVideo": caps_v2["referenceVideo"],
        "ttsModels": caps_v2["ttsModels"],
        "lipsyncModels": caps_v2["lipsyncModels"],
        "vramMb": caps_v2["vramMb"],
        "vramTier": caps_v2["vramTier"],
        "supportsOpticalBridge": caps_v2["supportsOpticalBridge"],
        "modelDescriptors": caps_v2["modelDescriptors"],
        "aivora_capabilities": caps_v2,
    }
    return JSONResponse(status_code=200 if comfy_reachable else 503, content=payload)


@app.post("/aivora/images/generate", dependencies=[Depends(require_bearer_token)])
def generate_image(req: ImageGenRequest) -> Response:
    template = ensure_model_ready_and_load_template(req.model)
    if req.reference_image_base64 and not workflow_uses_ref_image(template):
        raise HTTPException(status_code=422, detail="当前图像工作流不支持参考图，请更换工作流或明确移除参考图。")
    width, height = resolve_image_dimensions(req.aspect_ratio)
    ref_file = (
        upload_image_to_comfy(req.reference_image_base64)
        if req.reference_image_base64 and workflow_uses_ref_image(template)
        else None
    )
    graph = render_workflow_graph(
        template,
        prompt=req.prompt,
        negative_prompt=req.negative_prompt,
        width=width,
        height=height,
        ref_filename=ref_file,
        duration_sec=0,
    )
    prompt_id = queue_comfy_prompt(graph)

    deadline = time.time() + 170
    while time.time() < deadline:
        entry = fetch_history_entry(prompt_id)
        if entry:
            err_msg = extract_entry_error(entry)
            if err_msg:
                raise HTTPException(status_code=502, detail=err_msg)
            media = extract_media_from_entry(entry, "image")
            if media:
                qs = urllib.parse.urlencode(media)
                png_bytes = comfy_request("GET", f"/view?{qs}")
                return Response(content=png_bytes, media_type="image/png")
            status_obj = entry.get("status")
            if isinstance(status_obj, dict) and status_obj.get("completed"):
                raise HTTPException(status_code=502, detail="ComfyUI 工作流已结束但未输出图片文件")
        time.sleep(1.5)
    raise HTTPException(status_code=504, detail="ComfyUI image generation timed out")


@app.post("/aivora/videos/submit", dependencies=[Depends(require_bearer_token)])
def submit_video(req: VideoSubmitRequest) -> dict[str, str]:
    template = ensure_model_ready_and_load_template(req.model)
    if req.image_base64 and not workflow_uses_ref_image(template):
        raise HTTPException(status_code=422, detail="当前视频工作流不支持首帧图，请更换工作流或明确移除首帧。")
    width, height = resolve_video_dimensions(req.model, req.aspect_ratio)
    ref_file = (
        upload_image_to_comfy(req.image_base64, "aivora_firstframe")
        if req.image_base64 and workflow_uses_ref_image(template)
        else None
    )
    graph = render_workflow_graph(
        template,
        prompt=req.prompt,
        negative_prompt=req.negative_prompt,
        width=width,
        height=height,
        ref_filename=ref_file,
        duration_sec=req.duration_sec,
    )
    task_id = queue_comfy_prompt(graph)
    return {"task_id": task_id}


@app.get("/aivora/videos/status/{task_id}", dependencies=[Depends(require_bearer_token)])
def video_status(task_id: str) -> dict[str, Any]:
    safe_tid = validate_safe_id(task_id, "task_id")
    entry = fetch_history_entry(safe_tid)
    if entry:
        media = extract_media_from_entry(entry, "video")
        if media:
            return {
                "status": "succeeded",
                "progress": 100,
                "download_url": f"/aivora/videos/download/{urllib.parse.quote(safe_tid, safe='')}",
            }
        err_msg = extract_entry_error(entry)
        if err_msg:
            return {"status": "failed", "progress": 0, "error": err_msg}
        status_obj = entry.get("status")
        if isinstance(status_obj, dict) and status_obj.get("completed"):
            return {
                "status": "failed",
                "progress": 0,
                "error": "ComfyUI 工作流已完成但未生成有效视频文件（请检查 VHS_VideoCombine 与 FFmpeg）",
            }
        return {"status": "running", "progress": 75}

    queue_state = detect_queue_state(safe_tid)
    if queue_state == "queued":
        return {"status": "queued", "progress": 15}
    if queue_state == "running":
        return {"status": "running", "progress": 50}
    return {
        "status": "failed",
        "progress": 0,
        "error": "ComfyUI 未找到该任务记录（可能算力端已重启或任务号无效）",
    }


@app.get("/aivora/videos/download/{task_id}", dependencies=[Depends(require_bearer_token)])
def download_video(task_id: str) -> Response:
    safe_tid = validate_safe_id(task_id, "task_id")
    media = find_history_media(safe_tid, "video")
    if not media:
        raise HTTPException(status_code=404, detail="Video output not ready or task not found")
    qs = urllib.parse.urlencode(media)
    mp4_bytes = comfy_request("GET", f"/view?{qs}")
    return Response(content=mp4_bytes, media_type="video/mp4")


@app.post("/aivora/tts/generate", dependencies=[Depends(require_bearer_token)])
def generate_tts(req: TtsGenerateRequest) -> dict[str, Any]:
    allowed = set(_parse_csv_env("AIVORA_TTS_MODELS", DEFAULT_TTS_MODELS))
    return requests.generate_tts(req, validate_safe_id, _has_auxiliary_weights, allowed)


@app.post("/aivora/lipsync/run", dependencies=[Depends(require_bearer_token)])
def run_lipsync(req: LipsyncRunRequest) -> dict[str, Any]:
    allowed = set(_parse_csv_env("AIVORA_LIPSYNC_MODELS", DEFAULT_LIPSYNC_MODELS))
    return requests.run_lipsync(req, validate_safe_id, _has_auxiliary_weights, allowed)


@app.post("/aivora/vfi/bridge", dependencies=[Depends(require_bearer_token)])
def bridge_vfi(req: VfiBridgeRequest) -> dict[str, Any]:
    return requests.bridge_vfi(req, validate_safe_id, _has_auxiliary_weights, set(DEFAULT_VFI_MODELS))
