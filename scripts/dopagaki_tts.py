#!/usr/bin/env python3
"""
Multi-cast Japanese Neural TTS + Studio Procedural Beatbox / Musical / Anime-OP BGM Mixer.
"""
import asyncio
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import wave

import edge_tts
import numpy as np

SR = 24000

VOICE_PROFILES = {
    "nanami": {
        "neural": "ja-JP-NanamiNeural",
        "label": "Nanami",
        "af": "highpass=f=85,equalizer=f=3200:t=q:w=1.2:g=1.8",
    },
    "keita": {
        "neural": "ja-JP-KeitaNeural",
        "label": "Keita",
        "af": "highpass=f=80,equalizer=f=2400:t=q:w=1.2:g=1.8",
    },
    "mika": {
        "neural": "ja-JP-NanamiNeural",
        "label": "Mika(元気女子)",
        "af": "rubberband=pitch=1.15:formant=shifted,highpass=f=110,equalizer=f=3800:t=q:w=1.1:g=2.8",
    },
    "saki": {
        "neural": "ja-JP-NanamiNeural",
        "label": "Saki(お姉さん)",
        "af": "rubberband=pitch=0.89:formant=shifted,highpass=f=80,equalizer=f=280:t=q:w=1.0:g=2.2,equalizer=f=3000:t=q:w=1.2:g=1.2",
    },
    "ren": {
        "neural": "ja-JP-KeitaNeural",
        "label": "Ren(低音MC)",
        "af": "rubberband=pitch=0.85:formant=shifted,highpass=f=65,equalizer=f=180:t=q:w=1.1:g=3.0,equalizer=f=2600:t=q:w=1.2:g=2.2",
    },
    "daiki": {
        "neural": "ja-JP-KeitaNeural",
        "label": "Daiki(熱血少年)",
        "af": "rubberband=pitch=1.14:formant=shifted,highpass=f=95,equalizer=f=3100:t=q:w=1.2:g=2.6",
    },
    "ava": {
        "neural": "en-US-AvaMultilingualNeural",
        "label": "Ava(MC)",
        "af": "highpass=f=85,equalizer=f=3200:t=q:w=1.2:g=1.5",
    },
    "andrew": {
        "neural": "en-US-AndrewMultilingualNeural",
        "label": "Andrew(MC)",
        "af": "highpass=f=75,equalizer=f=2200:t=q:w=1.2:g=1.8",
    },
}

DELIVERY_AF = {
    "normal": "acompressor=threshold=-16dB:ratio=3:attack=5:release=60",
    "rap": "acompressor=threshold=-18dB:ratio=4.5:attack=3:release=45,equalizer=f=3600:t=q:w=1.1:g=2.5,aecho=0.82:0.86:48:0.13",
    "musical": "acompressor=threshold=-16dB:ratio=3.2:attack=5:release=70,aecho=0.85:0.88:34|68:0.16|0.09",
    "chorus": "acompressor=threshold=-18dB:ratio=3.5:attack=4:release=60,chorus=0.6:0.85:28|42:0.28|0.24:0.25|0.32:1.6|2.0,aecho=0.84:0.88:42:0.15",
    "hype": "acompressor=threshold=-19dB:ratio=4.5:attack=3:release=45,equalizer=f=4000:t=q:w=1.2:g=3.0",
    "chill": "acompressor=threshold=-15dB:ratio=2.5:attack=8:release=90,equalizer=f=240:t=q:w=1.0:g=1.8,aecho=0.86:0.88:52:0.11",
}


def resolve_profile(raw):
    key = (raw or "nanami").strip().lower()
    if key in VOICE_PROFILES:
        return key, VOICE_PROFILES[key]
    for k in VOICE_PROFILES:
        if k in key:
            return k, VOICE_PROFILES[k]
    return "nanami", VOICE_PROFILES["nanami"]


def clean_spoken(text):
    t = re.sub(r"[#*_`~<>|｜]", " ", text or "")
    t = re.sub(r"https?://\S+", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t or "つづきを見てみよう。"


def read_wav_mono(path):
    with wave.open(path, "rb") as wf:
        raw = wf.readframes(wf.getnframes())
        arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
        if wf.getnchannels() == 2:
            arr = arr.reshape(-1, 2).mean(axis=1)
        return arr


def write_wav_stereo(path, left, right):
    stereo = np.stack([left, right], axis=1)
    stereo = np.clip(stereo, -0.98, 0.98)
    pcm = (stereo * 32767.0).astype(np.int16)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())


async def synth_scene(idx, text, voice_raw, rate, pitch, delivery, tmp_dir, sem=None):
    spoken = clean_spoken(text)
    v_key, prof = resolve_profile(voice_raw)
    raw_mp3 = os.path.join(tmp_dir, f"raw_{idx:02d}.mp3")
    proc_wav = os.path.join(tmp_dir, f"proc_{idx:02d}.wav")

    attempts = [
        (prof["neural"], rate, pitch),
        (prof["neural"], rate, "+0Hz"),
        ("ja-JP-KeitaNeural" if v_key in ("keita", "ren", "daiki", "andrew") else "ja-JP-NanamiNeural", rate, "+0Hz"),
    ]
    cues = []
    last_err = None
    for attempt_i, (neural_v, a_rate, a_pitch) in enumerate(attempts):
        try:
            cues = []
            async def _run_comm():
                comm = edge_tts.Communicate(spoken, neural_v, rate=a_rate, pitch=a_pitch)
                with open(raw_mp3, "wb") as f:
                    async for chunk in comm.stream():
                        ctype = chunk.get("type")
                        if ctype == "audio":
                            f.write(chunk["data"])
                        elif ctype in ("WordBoundary", "SentenceBoundary"):
                            offset_ms = int(round(chunk.get("offset", 0) / 10000))
                            dur_ms = int(round(chunk.get("duration", 0) / 10000))
                            txt = (chunk.get("text") or "").strip()
                            if txt:
                                cues.append({
                                    "startMs": offset_ms,
                                    "endMs": offset_ms + max(120, dur_ms),
                                    "text": txt,
                                })
            if sem is not None:
                async with sem:
                    await _run_comm()
            else:
                await _run_comm()
            if os.path.exists(raw_mp3) and os.path.getsize(raw_mp3) > 256:
                last_err = None
                break
        except Exception as e:
            last_err = e
            await asyncio.sleep(0.5 * (attempt_i + 1))
    if last_err is not None:
        raise last_err

    deliv_af = DELIVERY_AF.get(delivery or "normal", DELIVERY_AF["normal"])
    af_chain = (
        f"silenceremove=start_periods=1:start_duration=0.01:start_threshold=-45dB,"
        f"areverse,silenceremove=start_periods=1:start_duration=0.01:start_threshold=-45dB,areverse,"
        f"{prof['af']},{deliv_af}"
    )
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error", "-i", raw_mp3,
            "-af", af_chain,
            "-ar", str(SR), "-ac", "1", "-c:a", "pcm_s16le",
            proc_wav,
        ],
        check=True,
    )

    samples = read_wav_mono(proc_wav)
    rms = float(np.sqrt(np.mean(samples ** 2) + 1e-9))
    if rms > 1e-4:
        gain = min(3.2, 0.19 / rms)
        samples = np.tanh(samples * gain * 1.08) / 1.08

    dur_ms = max(650, int(round(len(samples) * 1000.0 / SR)))

    if cues:
        first_offset = cues[0]["startMs"]
        last_end = max(c["endMs"] for c in cues)
        span = max(1, last_end - first_offset)
        scale = dur_ms / span if span > 0 else 1.0
        norm_cues = []
        for c in cues:
            s = max(0, int(round((c["startMs"] - first_offset) * scale)))
            e = min(dur_ms, max(s + 120, int(round((c["endMs"] - first_offset) * scale))))
            norm_cues.append({"startMs": s, "endMs": e, "text": c["text"]})
        cues = norm_cues
    else:
        cues = [{"startMs": 0, "endMs": dur_ms, "text": spoken}]

    return idx, v_key, samples, dur_ms, cues


def midi_to_hz(note):
    return 440.0 * (2.0 ** ((note - 69.0) / 12.0))


def add_mono(buf_l, buf_r, start, sig, pan=0.0, vol=1.0):
    if start >= len(buf_l) or len(sig) == 0:
        return
    end = min(len(buf_l), start + len(sig))
    if end <= start:
        return
    seg = sig[: end - start] * vol
    l_gain = math.cos((pan + 1.0) * math.pi * 0.25)
    r_gain = math.sin((pan + 1.0) * math.pi * 0.25)
    buf_l[start:end] += seg * l_gain
    buf_r[start:end] += seg * r_gain


def synth_kick(dur_s=0.18, f_start=150.0, f_end=44.0, click=0.35, rng=None):
    n = int(SR * dur_s)
    t = np.arange(n, dtype=np.float32) / SR
    freq = f_end + (f_start - f_end) * np.exp(-t * 34.0)
    phase = 2.0 * np.pi * np.cumsum(freq) / SR
    body = np.sin(phase) * np.exp(-t * 14.0)
    pop_env = np.exp(-t * 220.0)
    noise = (rng.standard_normal(n).astype(np.float32) if rng is not None else np.zeros(n, dtype=np.float32))
    return np.tanh((body * 1.35 + noise * pop_env * click) * 1.4).astype(np.float32)


def synth_snare(dur_s=0.14, beatbox=False, rng=None):
    n = int(SR * dur_s)
    t = np.arange(n, dtype=np.float32) / SR
    noise = rng.standard_normal(n).astype(np.float32)
    hp = np.diff(noise, prepend=0.0)
    if beatbox:
        snap = np.sin(2.0 * np.pi * (240.0 * np.exp(-t * 22.0) + 130.0) * t) * np.exp(-t * 36.0)
        air = hp * np.exp(-t * 26.0) * 0.72
        return np.tanh((snap * 0.75 + air) * 1.35).astype(np.float32)
    body = np.sin(2.0 * np.pi * 195.0 * t) * np.exp(-t * 32.0)
    wire = hp * np.exp(-t * 22.0) * 0.65
    return np.tanh((body * 0.6 + wire) * 1.2).astype(np.float32)


def synth_hihat(dur_s=0.045, open_hat=False, rng=None):
    n = int(SR * (0.14 if open_hat else dur_s))
    t = np.arange(n, dtype=np.float32) / SR
    noise = rng.standard_normal(n).astype(np.float32)
    hp = np.diff(np.diff(noise, prepend=0.0), prepend=0.0) * 0.45
    decay = 16.0 if open_hat else 85.0
    return (hp * np.exp(-t * decay)).astype(np.float32)


def synth_piano_chord(notes, dur_s, warm=False):
    n = int(SR * dur_s)
    t = np.arange(n, dtype=np.float32) / SR
    out = np.zeros(n, dtype=np.float32)
    attack = np.minimum(1.0, t / 0.008)
    env = attack * np.exp(-t * (2.6 if warm else 3.8))
    for midi in notes:
        f = midi_to_hz(midi)
        if warm:
            sig = np.sin(2 * np.pi * f * t) + 0.28 * np.sin(2 * np.pi * 2 * f * t) * np.exp(-t * 5.0) + 0.08 * np.sin(2 * np.pi * 3 * f * t) * np.exp(-t * 9.0)
        else:
            sig = (
                np.sin(2 * np.pi * f * t)
                + 0.42 * np.sin(2 * np.pi * 2 * f * t) * np.exp(-t * 4.5)
                + 0.18 * np.sin(2 * np.pi * 3 * f * t) * np.exp(-t * 8.0)
                + 0.08 * np.sin(2 * np.pi * 4 * f * t) * np.exp(-t * 14.0)
            )
        out += sig
    return (out / max(1, len(notes)) * env).astype(np.float32)


def synth_bass(midi, dur_s, sub808=False):
    n = int(SR * dur_s)
    t = np.arange(n, dtype=np.float32) / SR
    f = midi_to_hz(midi)
    if sub808:
        glide = f * (1.0 + 0.18 * np.exp(-t * 38.0))
        phase = 2.0 * np.pi * np.cumsum(glide) / SR
        env = np.minimum(1.0, t / 0.005) * np.exp(-t * 2.8)
        return (np.tanh((np.sin(phase) + 0.25 * np.sin(2 * phase)) * 1.45) * env).astype(np.float32)
    env = np.minimum(1.0, t / 0.006) * np.exp(-t * 5.2)
    sig = np.sin(2 * np.pi * f * t) + 0.45 * np.sin(2 * np.pi * 2 * f * t) * np.exp(-t * 8.0)
    return (np.tanh(sig * 1.15) * env).astype(np.float32)


def synth_pluck(midi, dur_s):
    n = int(SR * dur_s)
    t = np.arange(n, dtype=np.float32) / SR
    f = midi_to_hz(midi)
    env = np.minimum(1.0, t / 0.004) * np.exp(-t * 11.0)
    sig = (
        np.sin(2 * np.pi * f * t)
        + 0.5 * np.sin(2 * np.pi * 2 * f * t)
        + 0.3 * np.sin(2 * np.pi * 3 * f * t)
        + 0.15 * np.sin(2 * np.pi * 4 * f * t)
    )
    return (sig * 0.48 * env).astype(np.float32)


def synth_stinger(style, rng):
    dur_s = 0.22
    n = int(SR * dur_s)
    t = np.arange(n, dtype=np.float32) / SR
    if style == "musical-show":
        sig = np.sin(2 * np.pi * 1046.5 * t) * np.exp(-t * 12) + 0.6 * np.sin(2 * np.pi * 1568.0 * t) * np.exp(-t * 16)
        return (sig * 0.35).astype(np.float32)
    if style == "beatbox-rap":
        freq = 320.0 + 980.0 * np.sin(t * 28.0) ** 2
        sig = np.sin(2 * np.pi * np.cumsum(freq) / SR) * np.exp(-t * 16.0)
        return (sig * 0.32).astype(np.float32)
    noise = np.diff(rng.standard_normal(n).astype(np.float32), prepend=0.0)
    env = np.sin(np.pi * (t / dur_s)) ** 1.6
    return (noise * env * 0.22).astype(np.float32)


def generate_bgm(total_samples, bpm, style, scene_starts_samples):
    left = np.zeros(total_samples, dtype=np.float32)
    right = np.zeros(total_samples, dtype=np.float32)
    if style == "none" or total_samples <= 0:
        return left, right

    rng = np.random.default_rng(42 + int(bpm) + sum(ord(c) for c in style))
    bpm = max(84, min(168, int(bpm or 124)))
    step_s = 60.0 / bpm / 4.0
    step_samples = max(1, int(round(step_s * SR)))
    total_steps = int(math.ceil(total_samples / step_samples))

    if style == "beatbox-rap":
        bass_prog = [45, 41, 43, 40]
        chord_prog = [[57, 60, 64], [53, 57, 60], [55, 59, 62], [52, 55, 59]]
        kick_steps = {0, 3, 6, 10, 14}
        snare_steps = {4, 12}
        for step in range(total_steps):
            pos = step * step_samples
            in_bar = step % 16
            bar = (step // 16) % 4
            if in_bar in kick_steps:
                add_mono(left, right, pos, synth_kick(0.19, 155, 42, click=0.5, rng=rng), pan=0.0, vol=0.55)
            if in_bar in snare_steps:
                add_mono(left, right, pos, synth_snare(0.13, beatbox=True, rng=rng), pan=0.06, vol=0.46)
            if in_bar % 2 == 0 or in_bar in (7, 11, 15):
                is_open = in_bar == 14
                vol = 0.24 if in_bar % 4 == 0 else 0.14
                add_mono(left, right, pos, synth_hihat(open_hat=is_open, rng=rng), pan=-0.22 if in_bar % 2 == 0 else 0.22, vol=vol)
            if in_bar in (0, 6, 10):
                add_mono(left, right, pos, synth_bass(bass_prog[bar], step_s * 5.2, sub808=True), pan=0.0, vol=0.38)
            if in_bar in (0, 8):
                add_mono(left, right, pos, synth_piano_chord(chord_prog[bar], step_s * 6.0, warm=True), pan=-0.18 if in_bar == 0 else 0.18, vol=0.22)

    elif style == "musical-show":
        chords = [
            [60, 64, 67, 72], [59, 62, 67, 71], [57, 60, 64, 69], [53, 57, 60, 65],
            [50, 53, 57, 62], [55, 59, 62, 65], [60, 64, 67, 72], [55, 59, 62, 67],
        ]
        bass_notes = [48, 47, 45, 41, 50, 43, 48, 43]
        for step in range(total_steps):
            pos = step * step_samples
            in_bar = step % 16
            bar = (step // 16) % len(chords)
            if in_bar in (0, 4, 8, 12):
                vol = 0.30 if in_bar in (0, 8) else 0.22
                add_mono(left, right, pos, synth_piano_chord(chords[bar], step_s * 4.5, warm=False), pan=-0.25 if in_bar % 8 == 0 else 0.25, vol=vol)
            if in_bar in (0, 6, 8, 14):
                note = bass_notes[bar] + (7 if in_bar in (6, 14) else 0)
                add_mono(left, right, pos, synth_bass(note, step_s * 3.8, sub808=False), pan=0.0, vol=0.34)
            if in_bar in (0, 8):
                add_mono(left, right, pos, synth_kick(0.14, 125, 52, click=0.15, rng=rng), pan=0.0, vol=0.34)
            if in_bar in (4, 12):
                add_mono(left, right, pos, synth_snare(0.10, beatbox=False, rng=rng), pan=0.12, vol=0.25)
            if in_bar in (0, 3, 4, 7, 8, 11, 12, 15):
                add_mono(left, right, pos, synth_hihat(rng=rng), pan=0.25, vol=0.11)
            if in_bar in (0, 6, 12):
                top = chords[bar][in_bar // 6 % len(chords[bar])] + 12
                add_mono(left, right, pos, synth_pluck(top, step_s * 3.2), pan=-0.35 if in_bar == 0 else 0.35, vol=0.14)

    elif style == "anime-op":
        chords = [[53, 57, 60, 65], [55, 59, 62, 67], [52, 55, 59, 64], [57, 60, 64, 69]]
        bass_notes = [41, 43, 40, 45]
        arp_idx = [0, 1, 2, 3, 2, 1, 3, 2]
        for step in range(total_steps):
            pos = step * step_samples
            in_bar = step % 16
            bar = (step // 16) % 4
            if in_bar in (0, 6, 8, 10):
                add_mono(left, right, pos, synth_kick(0.15, 145, 48, click=0.3, rng=rng), pan=0.0, vol=0.46)
            if in_bar in (4, 12):
                add_mono(left, right, pos, synth_snare(0.13, beatbox=False, rng=rng), pan=0.05, vol=0.40)
            if in_bar % 2 == 0:
                add_mono(left, right, pos, synth_hihat(open_hat=(in_bar == 0), rng=rng), pan=0.2, vol=0.16)
                add_mono(left, right, pos, synth_bass(bass_notes[bar], step_s * 2.1, sub808=False), pan=0.0, vol=0.30)
                note = chords[bar][arp_idx[(in_bar // 2) % len(arp_idx)]] + 12
                add_mono(left, right, pos, synth_pluck(note, step_s * 2.2), pan=-0.32 if (in_bar // 2) % 2 == 0 else 0.32, vol=0.18)
            if in_bar in (0, 8):
                add_mono(left, right, pos, synth_piano_chord(chords[bar], step_s * 6.5, warm=False), pan=0.0, vol=0.22)

    elif style == "lofi-chill":
        chords = [[50, 53, 57, 60, 64], [55, 59, 62, 65, 69], [48, 52, 55, 59, 62], [45, 49, 52, 55, 60]]
        bass_notes = [38, 43, 36, 45]
        for step in range(total_steps):
            pos = step * step_samples
            in_bar = step % 16
            bar = (step // 16) % 4
            if in_bar == 0:
                add_mono(left, right, pos, synth_piano_chord(chords[bar], step_s * 14.0, warm=True), pan=-0.12, vol=0.32)
            if in_bar in (0, 10):
                add_mono(left, right, pos, synth_kick(0.17, 118, 44, click=0.1, rng=rng), pan=0.0, vol=0.34)
                add_mono(left, right, pos, synth_bass(bass_notes[bar], step_s * 7.0, sub808=False), pan=0.0, vol=0.28)
            if in_bar in (4, 12):
                add_mono(left, right, pos, synth_snare(0.11, beatbox=False, rng=rng), pan=0.1, vol=0.22)
            if in_bar % 2 == 0:
                add_mono(left, right, pos, synth_hihat(rng=rng), pan=-0.22, vol=0.08)

    elif style == "news-tension":
        roots = [52, 48, 50, 47]
        for step in range(total_steps):
            pos = step * step_samples
            in_bar = step % 16
            bar = (step // 16) % 4
            if in_bar in (0, 8):
                add_mono(left, right, pos, synth_kick(0.16, 130, 42, click=0.2, rng=rng), pan=0.0, vol=0.42)
                add_mono(left, right, pos, synth_bass(roots[bar] - 12, step_s * 6.0, sub808=True), pan=0.0, vol=0.34)
            if in_bar % 2 == 0:
                p_note = roots[bar] + (12 if in_bar % 4 == 0 else 19)
                add_mono(left, right, pos, synth_pluck(p_note, step_s * 1.4), pan=-0.28 if in_bar % 4 == 0 else 0.28, vol=0.18)
            if in_bar in (4, 12):
                add_mono(left, right, pos, synth_hihat(rng=rng), pan=0.15, vol=0.14)

    else:
        chords = [[60, 64, 67], [62, 65, 69], [59, 62, 67], [60, 64, 67]]
        bass_notes = [48, 50, 43, 48]
        for step in range(total_steps):
            pos = step * step_samples
            in_bar = step % 16
            bar = (step // 16) % 4
            if in_bar in (0, 6, 8, 14):
                add_mono(left, right, pos, synth_kick(0.15, 140, 48, click=0.22, rng=rng), pan=0.0, vol=0.42)
            if in_bar in (4, 12):
                add_mono(left, right, pos, synth_snare(0.11, beatbox=False, rng=rng), pan=0.08, vol=0.34)
            if in_bar % 2 == 0:
                add_mono(left, right, pos, synth_hihat(rng=rng), pan=-0.2, vol=0.12)
            if in_bar in (0, 3, 6, 10, 12):
                note = bass_notes[bar] + (12 if in_bar in (3, 10) else 0)
                add_mono(left, right, pos, synth_bass(note, step_s * 2.4, sub808=False), pan=0.0, vol=0.32)
            if in_bar in (2, 6, 10, 14):
                add_mono(left, right, pos, synth_piano_chord(chords[bar], step_s * 2.5, warm=False), pan=0.26 if in_bar % 4 == 2 else -0.26, vol=0.22)

    stinger = synth_stinger(style, rng)
    for st in scene_starts_samples[1:]:
        add_mono(left, right, max(0, st - int(0.05 * SR)), stinger, pan=0.0, vol=0.45)

    left = np.tanh(left * 0.95)
    right = np.tanh(right * 0.95)
    fade_n = min(int(0.12 * SR), total_samples // 4)
    if fade_n > 0:
        ramp_in = np.linspace(0.0, 1.0, fade_n, dtype=np.float32)
        ramp_out = np.linspace(1.0, 0.0, fade_n, dtype=np.float32)
        left[:fade_n] *= ramp_in
        right[:fade_n] *= ramp_in
        left[-fade_n:] *= ramp_out
        right[-fade_n:] *= ramp_out
    return left, right


async def main():
    payload = json.loads(sys.stdin.read())
    default_voice = payload.get("voice", "nanami")
    default_rate = payload.get("rate", "+20%")
    default_pitch = payload.get("pitch", "+0Hz")
    gap_ms = int(payload.get("gapMs", 45))
    bgm_style = (payload.get("bgmStyle") or "variety-pop").strip().lower()
    bpm = int(payload.get("bpm") or 126)
    output_path = payload["outputPath"]
    scenes = payload["scenes"]

    os.makedirs(os.path.dirname(output_path), exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="dopagaki_tts_") as tmp_dir:
        sem = asyncio.Semaphore(2)
        tasks = [
            synth_scene(
                i,
                s.get("text", ""),
                s.get("voice") or default_voice,
                s.get("rate") or default_rate,
                s.get("pitch") or default_pitch,
                s.get("delivery") or ("rap" if bgm_style == "beatbox-rap" else "musical" if bgm_style == "musical-show" else "normal"),
                tmp_dir,
                sem,
            )
            for i, s in enumerate(scenes)
        ]
        results = await asyncio.gather(*tasks)
        results.sort(key=lambda r: r[0])

        beat_ms = 60000.0 / max(84, min(168, bpm))
        half_beat_ms = beat_ms / 2.0
        beat_locked = bgm_style in ("beatbox-rap", "musical-show", "anime-op")

        cursor_ms = 140 if beat_locked else 0
        timeline = []
        placements = []
        for i, (_, v_key, samples, dur_ms, cues) in enumerate(results):
            if i > 0:
                if beat_locked:
                    min_next = cursor_ms + 35
                    snapped = math.ceil(min_next / half_beat_ms) * half_beat_ms
                    if snapped - min_next > 170:
                        snapped = min_next
                    cursor_ms = int(round(snapped))
                else:
                    cursor_ms += gap_ms

            start_ms = cursor_ms
            end_ms = start_ms + dur_ms
            shifted_cues = [
                {
                    "startMs": start_ms + c["startMs"],
                    "endMs": start_ms + c["endMs"],
                    "text": c["text"],
                }
                for c in cues
            ]
            timeline.append({
                "id": scenes[i]["id"],
                "audioStartMs": start_ms,
                "audioEndMs": end_ms,
                "durationMs": dur_ms,
                "cues": shifted_cues,
            })
            placements.append((int(round(start_ms * SR / 1000.0)), samples, v_key))
            cursor_ms = end_ms

        tail_ms = 260 if bgm_style != "none" else 60
        total_ms = cursor_ms + tail_ms
        total_samples = max(SR, int(round(total_ms * SR / 1000.0)))

        vox_l = np.zeros(total_samples, dtype=np.float32)
        vox_r = np.zeros(total_samples, dtype=np.float32)
        voice_env = np.zeros(total_samples, dtype=np.float32)
        scene_starts = []
        for i, (start_samp, samples, v_key) in enumerate(placements):
            scene_starts.append(start_samp)
            pan = 0.0 if len(placements) == 1 else (-0.08 if i % 2 == 0 else 0.08)
            add_mono(vox_l, vox_r, start_samp, samples, pan=pan, vol=1.0)
            end_samp = min(total_samples, start_samp + len(samples))
            if end_samp > start_samp:
                voice_env[start_samp:end_samp] = np.maximum(
                    voice_env[start_samp:end_samp],
                    np.abs(samples[: end_samp - start_samp]),
                )

        has_bgm = bgm_style != "none"
        if has_bgm:
            bgm_l, bgm_r = generate_bgm(total_samples, bpm, bgm_style, scene_starts)
            win = max(1, int(0.12 * SR))
            kernel = np.ones(win, dtype=np.float32) / win
            smooth_v = np.convolve(voice_env, kernel, mode="same")
            duck = 1.0 - np.clip(smooth_v * 6.2, 0.0, 0.62)
            bgm_gain = 0.34 if bgm_style in ("beatbox-rap", "anime-op") else 0.30
            mix_l = np.tanh((vox_l * 0.92 + bgm_l * bgm_gain * duck) * 1.08)
            mix_r = np.tanh((vox_r * 0.92 + bgm_r * bgm_gain * duck) * 1.08)
        else:
            mix_l = np.tanh(vox_l * 0.98)
            mix_r = np.tanh(vox_r * 0.98)

        mix_wav = os.path.join(tmp_dir, "mix.wav")
        write_wav_stereo(mix_wav, mix_l, mix_r)

        tmp_out = f"{output_path}.tmp.{os.getpid()}.mp3"
        subprocess.run(
            [
                "ffmpeg", "-y", "-v", "error", "-i", mix_wav,
                "-c:a", "libmp3lame", "-ar", str(SR), "-ac", "2", "-b:a", "128k",
                tmp_out,
            ],
            check=True,
        )
        os.replace(tmp_out, output_path)

        probe = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", output_path],
            capture_output=True,
            text=True,
        )
        try:
            final_total_ms = max(cursor_ms, int(round(float(probe.stdout.strip()) * 1000)))
        except Exception:
            final_total_ms = total_ms

        if timeline:
            timeline[-1]["audioEndMs"] = final_total_ms
            timeline[-1]["durationMs"] = max(700, final_total_ms - timeline[-1]["audioStartMs"])

        voices_used = []
        for _, v_key, _, _, _ in results:
            lbl = VOICE_PROFILES[v_key]["label"]
            if lbl not in voices_used:
                voices_used.append(lbl)

        print(json.dumps({
            "ok": True,
            "voice": "+".join(voices_used),
            "bgmStyle": bgm_style,
            "hasBgm": has_bgm,
            "totalDurationMs": final_total_ms,
            "scenes": timeline,
        }, ensure_ascii=False))


if __name__ == "__main__":
    asyncio.run(main())
