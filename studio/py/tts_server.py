"""Narration server for the Tutorial Studio worker.

Reads one JSON request per line on stdin: {"id": ..., "text": ..., "out": "/path.wav"}
and answers one JSON line on stdout: {"id": ..., "ok": true, "ms": 2310} once the
WAV is written. The model loads once, so each line costs only its synthesis.

Engines:
  kokoro  (default) — Kokoro-82M, open weights (Apache-2.0), 24 kHz.
  silent  — a silent clip of the estimated speaking time. For developing the
            recorder on a machine that cannot download the model; the worker
            refuses it for real jobs (STUDIO_ALLOW_SILENT is only set locally).
"""
import json
import os
import re
import sys

import numpy as np
import soundfile as sf

ENGINE = os.environ.get("STUDIO_TTS", "kokoro")
VOICE = os.environ.get("STUDIO_VOICE", "af_heart")
SPEED = float(os.environ.get("STUDIO_SPEED", "1.0"))
RATE = 24000
# Kokoro voices offered in the Studio (American and British English).
VOICES = {"af_heart", "af_bella", "af_nicole", "am_michael", "am_fenrir", "bf_emma", "bm_george"}


def say(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def speakable(text: str) -> str:
    # Curly quotes and arrows read badly; the narration is plain speech.
    t = text.replace("“", '"').replace("”", '"').replace("’", "'").replace("→", " to ")
    return re.sub(r"\s+", " ", t).strip()


_BRITISH = None


def british():
    global _BRITISH
    if _BRITISH is None:
        from kokoro import KPipeline

        _BRITISH = KPipeline(lang_code="b", repo_id="hexgrad/Kokoro-82M")
    return _BRITISH


def main():
    pipeline = None
    if ENGINE == "kokoro":
        from kokoro import KPipeline  # noqa: WPS433 (heavy import, only here)

        pipeline = KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M")
        # Warm the voice so the first real line is not slow.
        for _ in pipeline("Ready.", voice=VOICE, speed=SPEED):
            pass
    elif ENGINE != "silent":
        say({"ready": False, "error": f"unknown engine {ENGINE}"})
        return
    say({"ready": True, "engine": ENGINE, "voice": VOICE if ENGINE == "kokoro" else None, "rate": RATE})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = {}
        try:
            req = json.loads(line)
            text = speakable(str(req.get("text", "")))
            out = str(req["out"])
            voice = req.get("voice") if req.get("voice") in VOICES else VOICE
            if not text:
                audio = np.zeros(int(RATE * 0.2), dtype=np.float32)
            elif pipeline is None:
                words = max(1, len(text.split()))
                audio = np.zeros(int(RATE * (0.4 + words / 2.7)), dtype=np.float32)
            else:
                parts = []
                use = pipeline if voice[0] == "a" else british()
                for _gs, _ps, chunk in use(text, voice=voice, speed=SPEED, split_pattern=r"\n+"):
                    a = chunk.numpy() if hasattr(chunk, "numpy") else np.asarray(chunk)
                    parts.append(a.astype(np.float32))
                    parts.append(np.zeros(int(RATE * 0.12), dtype=np.float32))
                audio = np.concatenate(parts) if parts else np.zeros(int(RATE * 0.2), dtype=np.float32)
                peak = float(np.max(np.abs(audio))) if audio.size else 0.0
                if peak > 0:
                    audio = audio * (0.89 / peak)
            sf.write(out, audio, RATE, subtype="PCM_16")
            say({"id": req.get("id"), "ok": True, "ms": int(round(len(audio) * 1000 / RATE)), "voice": voice if pipeline is not None else None})
        except Exception as e:  # report and keep serving
            say({"id": req.get("id") if isinstance(req, dict) else None, "ok": False, "error": str(e)[:300]})


if __name__ == "__main__":
    main()
