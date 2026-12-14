"""One 16 kHz mono PCM utterance. No ambient credentials, recordings or network."""
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1] / ".private" / "asr"
sys.path.insert(0, str(ROOT / "runtime"))

import numpy as np
import sherpa_onnx


def main():
    pcm = sys.stdin.buffer.read(27 * 32000 + 1)
    if not pcm or len(pcm) % 2 or len(pcm) > 27 * 32000:
        raise ValueError("invalid PCM")
    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(ROOT / "model.int8.onnx"),
        tokens=str(ROOT / "tokens.txt"),
        num_threads=3,
        language="zh",
        use_itn=True,
        provider="cpu",
    )
    stream = recognizer.create_stream()
    wave = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    stream.accept_waveform(16000, wave)
    recognizer.decode_stream(stream)
    sys.stdout.buffer.write(stream.result.text.strip().encode("utf-8"))


if __name__ == "__main__":
    main()
