"""Speech for Fry Live's voice tests, made with libespeak-ng (Phase 8 §14.3).

    python3 speech.py out.wav "at:0.3" "Fry, fill in the city" "at:4.5" "Fry, actually Porto"

Each "at:<seconds>" pads with silence up to that time; "silence:<seconds>" adds silence; any
other argument is spoken. Prints JSON: the sample rate, the length, and each phrase's start
and end in seconds. Needs only libespeak-ng.so.1, which GNOME's screen reader depends on.
"""
import ctypes
import json
import struct
import sys
import wave

lib = ctypes.CDLL("libespeak-ng.so.1")
SYNTH_CB = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.POINTER(ctypes.c_short), ctypes.c_int, ctypes.c_void_p)
samples = []


@SYNTH_CB
def collect(wav, n, _events):
    if wav and n > 0:
        samples.extend(wav[:n])
    return 0


AUDIO_OUTPUT_SYNCHRONOUS = 2
ESPEAK_CHARS_AUTO = 0
ESPEAK_SSML_END = 0x1  # end-of-text flag position in espeak_Synth's flags (espeakENDPAUSE)
rate = lib.espeak_Initialize(AUDIO_OUTPUT_SYNCHRONOUS, 0, None, 0)
if rate <= 0:
    sys.exit("libespeak-ng could not start")
lib.espeak_SetSynthCallback(collect)
lib.espeak_SetVoiceByName(b"en")

out, parts = sys.argv[1], sys.argv[2:]
pcm = []
phrases = []
for part in parts:
    if part.startswith("at:"):
        target = int(rate * float(part[3:]))
        if target < len(pcm):
            sys.exit(f"{part} is earlier than the audio so far ({len(pcm) / rate:.2f} s)")
        pcm.extend([0] * (target - len(pcm)))
        continue
    if part.startswith("silence:"):
        pcm.extend([0] * int(rate * float(part[8:])))
        continue
    samples.clear()
    text = part.encode() + b"\0"
    lib.espeak_Synth(text, len(text), 0, 0, 0, ESPEAK_CHARS_AUTO | ESPEAK_SSML_END, None, None)
    lib.espeak_Synchronize()
    # Trim espeak's own leading and trailing silence so the times are the voice's.
    lo = next((i for i, s in enumerate(samples) if abs(s) > 300), 0)
    hi = len(samples) - next((i for i, s in enumerate(reversed(samples)) if abs(s) > 300), 0)
    start = len(pcm)
    pcm.extend(samples[lo:hi])
    phrases.append({"text": part, "start": round(start / rate, 3), "end": round(len(pcm) / rate, 3)})
pcm.extend([0] * int(rate * 1.0))

with wave.open(out, "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(rate)
    w.writeframes(struct.pack(f"<{len(pcm)}h", *pcm))
print(json.dumps({"rate": rate, "seconds": round(len(pcm) / rate, 3), "phrases": phrases}))
