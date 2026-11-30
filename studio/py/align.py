"""Word timings for the finished narration track, with WhisperX.

    python align.py narration.wav words.json

Writes {"engine": "whisperx", "model": ..., "words": [{"word", "start", "end"}]}
with times in milliseconds. WhisperX transcribes with faster-whisper and then
force-aligns each word with a wav2vec2 model, which is what makes the
captions land on the spoken word rather than on a whole sentence.
"""
import json
import os
import sys


def main(wav: str, out: str) -> None:
    import whisperx  # heavy import, only here

    device = "cpu"
    model_name = os.environ.get("STUDIO_WHISPER_MODEL", "small.en")
    audio = whisperx.load_audio(wav)
    model = whisperx.load_model(model_name, device, compute_type="int8", language="en")
    result = model.transcribe(audio, batch_size=8, language="en")
    align_model, meta = whisperx.load_align_model(language_code="en", device=device)
    aligned = whisperx.align(result["segments"], align_model, meta, audio, device, return_char_alignments=False)
    words = []
    for seg in aligned.get("segments", []):
        for w in seg.get("words", []):
            if "start" in w and "end" in w and str(w.get("word", "")).strip():
                words.append({"word": str(w["word"]).strip(), "start": int(round(w["start"] * 1000)), "end": int(round(w["end"] * 1000))})
    with open(out, "w") as f:
        json.dump({"engine": "whisperx", "model": model_name, "words": words}, f)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
