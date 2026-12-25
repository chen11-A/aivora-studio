"""Unit tests for Worker Capability Contract v2 and mock-safe TTS/LipSync/VFI routes."""

from __future__ import annotations

import base64
import io
import json
import os
import sys
import unittest
import wave
from pathlib import Path
from unittest import mock

COLAB_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(COLAB_DIR))
import aivora_worker  # noqa: E402


class WorkerCapabilitiesV2Tests(unittest.TestCase):
    def test_vram_detection_no_gpu_safe_and_tier_classification(self) -> None:
        with (
            mock.patch.dict(os.environ, {"AIVORA_VRAM_MB": ""}, clear=False),
            mock.patch.dict(sys.modules, {"torch": None}),
            mock.patch.object(aivora_worker.subprocess, "check_output", side_effect=OSError("no nvidia-smi")),
        ):
            vram = aivora_worker.detect_vram_mb()
            self.assertIsNone(vram)
            self.assertEqual(aivora_worker.classify_vram_tier(vram), "8gb")

        self.assertEqual(aivora_worker.detect_vram_mb(override_mb=0), 0)
        self.assertEqual(aivora_worker.classify_vram_tier(0), "8gb")
        self.assertEqual(aivora_worker.classify_vram_tier(8192), "8gb")
        self.assertEqual(aivora_worker.classify_vram_tier(12288), "12gb")
        self.assertEqual(aivora_worker.classify_vram_tier(24576), "24gb")

        with mock.patch.dict(os.environ, {"AIVORA_VRAM_MB": "16384"}, clear=False):
            caps = aivora_worker.build_worker_capabilities_v2(["wan2.2-i2v-5b"])
            self.assertEqual(caps["vramMb"], 16384)
            self.assertEqual(caps["vramTier"], "12gb")

    def test_health_v2_contract_and_commercial_opensource_stack(self) -> None:
        with (
            mock.patch.dict(os.environ, {"AIVORA_VRAM_MB": "24576"}, clear=False),
            mock.patch.object(
                aivora_worker,
                "evaluate_all_models",
                return_value=(["flux-schnell"], {}, True),
            ),
            mock.patch.object(aivora_worker, "detect_gpu_name", return_value="NVIDIA L4, 24576 MiB"),
        ):
            resp = aivora_worker.health()
            self.assertEqual(resp.status_code, 200)
            body = json.loads(resp.body.decode("utf-8"))

            self.assertTrue(body["ok"])
            self.assertIsInstance(body["referenceImages"], bool)
            self.assertIsInstance(body["referenceVideo"], bool)
            self.assertTrue(body["referenceImages"])
            self.assertTrue(body["referenceVideo"])

            self.assertEqual(body["ttsModels"], ["cosyvoice-2.0", "gpt-sovits"])
            self.assertEqual(body["lipsyncModels"], ["musetalk-1.5"])
            self.assertEqual(body["vramMb"], 24576)
            self.assertEqual(body["vramTier"], "24gb")
            self.assertTrue(body["supportsOpticalBridge"])

            descriptors = {d["id"]: d for d in body["modelDescriptors"]}
            self.assertIn("wan2.1-vace", descriptors)
            vace = descriptors["wan2.1-vace"]
            self.assertEqual(vace["label"], "Wan2.1-VACE")
            self.assertEqual(vace["capability"], "video")
            self.assertTrue(vace["supportsReferenceImages"])
            self.assertTrue(vace["supportsReferenceVideo"])
            self.assertTrue(vace["supportsFirstLastFrame"])
            self.assertEqual(vace["vramTier"], "12gb")
            self.assertEqual(vace["minVramMb"], 12288)
            self.assertTrue(vace["commercialSafe"])
            self.assertEqual(vace["licenseNote"], "Apache-2.0")

            for expected_id in ("cosyvoice-2.0", "gpt-sovits", "musetalk-1.5", "rife-v4.25", "flux-schnell"):
                self.assertIn(expected_id, descriptors)
                self.assertTrue(descriptors[expected_id]["commercialSafe"])

            self.assertEqual(body["aivora_capabilities"]["version"], "aivora-worker-capabilities-v2")
            self.assertEqual(body["aivora_capabilities"]["vramTier"], "24gb")

    def test_mock_safe_tts_lipsync_and_vfi_routes(self) -> None:
        # 1. TTS (CosyVoice 2.0 & GPT-SoVITS)
        for model_id in ("cosyvoice-2.0", "gpt-sovits"):
            tts_res = aivora_worker.generate_tts(
                aivora_worker.TtsGenerateRequest(model=model_id, text="你好，欢迎来到夜色码头。", voice_id="role_a")
            )
            self.assertTrue(tts_res["ok"])
            self.assertEqual(tts_res["mode"], "dry_run_mock")
            self.assertFalse(tts_res["weights_loaded"])
            self.assertEqual(tts_res["model"], model_id)
            wav_bytes = base64.b64decode(tts_res["audio_base64"])
            with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
                self.assertEqual(wf.getnchannels(), 1)
                self.assertEqual(wf.getframerate(), 16000)

        with self.assertRaises(aivora_worker.HTTPException) as ctx:
            aivora_worker.generate_tts(
                aivora_worker.TtsGenerateRequest(model="cosyvoice-2.0", text="   ")
            )
        self.assertEqual(ctx.exception.status_code, 400)

        with self.assertRaises(aivora_worker.HTTPException) as ctx:
            aivora_worker.generate_tts(
                aivora_worker.TtsGenerateRequest(model="f5-tts", text="hello")
            )
        self.assertEqual(ctx.exception.status_code, 400)

        with self.assertRaises(aivora_worker.HTTPException) as ctx:
            aivora_worker.generate_tts(
                aivora_worker.TtsGenerateRequest(
                    model="cosyvoice-2.0", text="real check", mock=False, require_real_weights=True
                )
            )
        self.assertEqual(ctx.exception.status_code, 400)

        # 2. LipSync (MuseTalk 1.5 + bbox isolation)
        lip_res = aivora_worker.run_lipsync(
            aivora_worker.LipsyncRunRequest(
                model="musetalk-1.5",
                video_base64="ZmFrZXZpZGVv",
                audio_base64="ZmFrZWF1ZGlv",
                bbox=[100, 80, 340, 360],
                bbox_shift=-4,
                isolate_face_bbox=True,
            )
        )
        self.assertTrue(lip_res["ok"])
        self.assertEqual(lip_res["mode"], "dry_run_mock")
        self.assertFalse(lip_res["weights_loaded"])
        self.assertEqual(lip_res["bbox"], [100, 80, 340, 360])
        self.assertEqual(lip_res["bbox_shift"], -4)
        self.assertTrue(lip_res["isolate_face_bbox"])

        with self.assertRaises(aivora_worker.HTTPException) as ctx:
            aivora_worker.run_lipsync(
                aivora_worker.LipsyncRunRequest(
                    model="musetalk-1.5",
                    video_base64="ZmFrZQ==",
                    audio_base64="ZmFrZQ==",
                    bbox=[200, 100, 150, 300],
                )
            )
        self.assertEqual(ctx.exception.status_code, 400)

        # 3. VFI Optical Bridge (RIFE v4.25)
        vfi_res = aivora_worker.bridge_vfi(
            aivora_worker.VfiBridgeRequest(
                model="rife-v4.25",
                first_frame_base64="Zmlyc3Q=",
                last_frame_base64="bGFzdA==",
                num_frames=24,
                fps=24,
            )
        )
        self.assertTrue(vfi_res["ok"])
        self.assertEqual(vfi_res["mode"], "dry_run_mock")
        self.assertFalse(vfi_res["weights_loaded"])
        self.assertTrue(vfi_res["optical_bridge"])
        self.assertEqual(vfi_res["num_frames"], 24)

        with self.assertRaises(aivora_worker.HTTPException) as ctx:
            aivora_worker.bridge_vfi(
                aivora_worker.VfiBridgeRequest(
                    model="rife-v4.25",
                    first_frame_base64="Zmlyc3Q=",
                    last_frame_base64="bGFzdA==",
                    num_frames=1,
                )
            )
        self.assertEqual(ctx.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
