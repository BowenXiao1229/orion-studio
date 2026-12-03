"""Synthesize the 33.000-second stereo soundtrack & frame-synced UI foley
for the Orion Studio Open Source Edition promotional video (1920x1080 @ 60fps).

Design philosophy (mirroring the Tavotto launch film aesthetic):
- Clean, warm, restrained acoustic-electronic minimalism: C Major / A Minor
  pentatonic at 112 BPM (beat = 0.5357s), zero voiceover, zero harsh saws,
  zero EDM kick/snare.
- Warm felt marimba/kalimba plucks, airy glass bell / Rhodes harmonics,
  pure warm sub-bass swells, and Apple/Linear-grade tactile UI micro-foley.
- Convolution stereo room & airy hall reverbs via scipy.signal.fftconvolve.
- Exact 4-section energy arc including the signature 12.12s 55 Hz cobalt drop,
  the 13.45s-14.05s silent breath dip (< -40 dBFS), the 25.10/25.40/25.70s
  ascending triple checkmark climax, and the 29.75s-32.95s airy dark outro fade.

Output:
  promo-video/public/audio/orion-promo-33s.wav
  Stereo, 44100 Hz, 16-bit PCM, exactly 1,455,300 samples (33.000s).
"""

from __future__ import annotations

import math
import os
import wave
from pathlib import Path

import numpy as np
from scipy import signal

# ---------------------------------------------------------------------------
# Master Audio Format Constants
# ---------------------------------------------------------------------------
SR = 44100
DURATION_SEC = 33.0
N_SAMPLES = int(round(SR * DURATION_SEC))  # 1,455,300 exact samples
BPM = 112.0
BEAT = 60.0 / BPM          # 0.5357142857 s
HALF_BEAT = BEAT * 0.5     # 0.2678571429 s
TARGET_PEAK_DBFS = -1.5    # Exact peak target (~0.8414)

SCRIPT_DIR = Path(__file__).resolve().parent
PROJECT_DIR = SCRIPT_DIR.parent
OUTPUT_WAV = PROJECT_DIR / "public" / "audio" / "orion-promo-33s.wav"

# ---------------------------------------------------------------------------
# Pitch Helpers (A4 = 440 Hz, Equal Temperament)
# ---------------------------------------------------------------------------
_NOTE_OFFSETS = {
    "C": -9, "C#": -8, "Db": -8,
    "D": -7, "D#": -6, "Eb": -6,
    "E": -5,
    "F": -4, "F#": -3, "Gb": -3,
    "G": -2, "G#": -1, "Ab": -1,
    "A": 0,  "A#": 1,  "Bb": 1,
    "B": 2,
}


def note_hz(name: str) -> float:
    """Convert scientific pitch notation (e.g., 'C5', 'A1', 'G6') to Hz."""
    if len(name) >= 3 and name[1] in ("#", "b"):
        pitch, octave = name[:2], int(name[2:])
    else:
        pitch, octave = name[:1], int(name[1:])
    semitones_from_a4 = _NOTE_OFFSETS[pitch] + 12 * (octave - 4)
    return 440.0 * (2.0 ** (semitones_from_a4 / 12.0))


# ---------------------------------------------------------------------------
# Stereo Mixing & Panning Primitives
# ---------------------------------------------------------------------------
def pan_stereo(mono: np.ndarray, pan: float = 0.0, haas_ms: float = 0.35) -> np.ndarray:
    """Equal-power stereo panning with subtle micro-Haas width."""
    pan = float(np.clip(pan, -1.0, 1.0))
    angle = (pan + 1.0) * (math.pi * 0.25)
    gl = math.cos(angle)
    gr = math.sin(angle)
    n = len(mono)
    out = np.zeros((n, 2), dtype=np.float64)
    delay = int(round(abs(pan) * haas_ms * 1e-3 * SR))
    if delay > 0 and delay < n:
        if pan >= 0.0:
            # Sound slightly right -> delay left channel slightly
            out[delay:, 0] = mono[:-delay] * gl
            out[:, 1] = mono * gr
        else:
            out[:, 0] = mono * gl
            out[delay:, 1] = mono[:-delay] * gr
    else:
        out[:, 0] = mono * gl
        out[:, 1] = mono * gr
    return out


def add_stereo(bus: np.ndarray, sig: np.ndarray, start_sec: float, gain: float = 1.0) -> None:
    """Mix a stereo (N, 2) or mono (N,) buffer into a stereo bus at start_sec."""
    idx = int(round(start_sec * SR))
    if idx >= len(bus):
        return
    if sig.ndim == 1:
        sig = np.column_stack((sig, sig))
    src_start = 0
    if idx < 0:
        src_start = -idx
        idx = 0
    avail = min(len(sig) - src_start, len(bus) - idx)
    if avail <= 0:
        return
    bus[idx : idx + avail] += sig[src_start : src_start + avail] * gain


def lowpass_1d(x: np.ndarray, cutoff_hz: float, order: int = 2) -> np.ndarray:
    nyq = SR * 0.5
    wn = min(max(cutoff_hz / nyq, 1e-4), 0.99)
    sos = signal.butter(order, wn, btype="lowpass", output="sos")
    return signal.sosfilt(sos, x)


def highpass_1d(x: np.ndarray, cutoff_hz: float, order: int = 2) -> np.ndarray:
    nyq = SR * 0.5
    wn = min(max(cutoff_hz / nyq, 1e-4), 0.99)
    sos = signal.butter(order, wn, btype="highpass", output="sos")
    return signal.sosfilt(sos, x)


def bandpass_1d(x: np.ndarray, lo_hz: float, hi_hz: float, order: int = 2) -> np.ndarray:
    nyq = SR * 0.5
    lo = min(max(lo_hz / nyq, 1e-4), 0.98)
    hi = min(max(hi_hz / nyq, lo + 1e-4), 0.99)
    sos = signal.butter(order, [lo, hi], btype="bandpass", output="sos")
    return signal.sosfilt(sos, x)


def raised_cosine_attack(n: int, attack_sec: float) -> np.ndarray:
    env = np.ones(n, dtype=np.float64)
    a = min(int(round(attack_sec * SR)), n)
    if a > 1:
        env[:a] = 0.5 * (1.0 - np.cos(np.linspace(0.0, math.pi, a)))
    return env


def smooth_tail_fade(sig: np.ndarray, fade_sec: float = 0.015) -> np.ndarray:
    n = len(sig)
    f = min(int(round(fade_sec * SR)), n)
    if f > 1:
        ramp = 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, f)))
        if sig.ndim == 2:
            sig[-f:] *= ramp[:, None]
        else:
            sig[-f:] *= ramp
    return sig


def pink_noise(n: int, rng: np.random.Generator) -> np.ndarray:
    """Spectral 1/f pink noise normalized to unit std."""
    white = rng.standard_normal(n)
    spec = np.fft.rfft(white)
    freqs = np.fft.rfftfreq(n, d=1.0 / SR)
    scale = np.ones_like(freqs)
    scale[1:] = 1.0 / np.sqrt(freqs[1:])
    scale[0] = 0.0
    pink = np.fft.irfft(spec * scale, n=n)
    std = np.std(pink)
    return pink / std if std > 1e-12 else pink


# ---------------------------------------------------------------------------
# Instrument Synthesizers (Warm, Organic, Studio-Grade)
# ---------------------------------------------------------------------------
def synth_marimba(
    freq: float,
    dur: float = 0.95,
    vel: float = 1.0,
    brightness: float = 1.0,
    decay_scale: float = 1.0,
    pan: float = 0.0,
    rng: np.random.Generator | None = None,
) -> np.ndarray:
    """Warm felt marimba / kalimba bar pluck with wood mallet transient."""
    if rng is None:
        rng = np.random.default_rng(101)
    n = int(round(dur * SR))
    t = np.arange(n, dtype=np.float64) / SR

    # Higher notes decay slightly faster, lower notes resonate warmer
    pitch_factor = np.clip((523.25 / max(freq, 80.0)) ** 0.35, 0.58, 1.55)
    tau1 = 0.21 * pitch_factor * decay_scale
    tau2 = 0.072 * pitch_factor * decay_scale
    tau4 = 0.028 * pitch_factor * decay_scale

    # Subtle micro pitch drop at mallet impact (natural wooden bar physics)
    phase_mod = (0.0022 * freq) * (1.0 - np.exp(-t / 0.006)) * 0.006
    p1 = 2.0 * math.pi * (freq * t + phase_mod)

    sig = 1.00 * np.sin(p1) * np.exp(-t / tau1)
    sig += (0.16 * brightness) * np.sin(2.0 * p1 + 0.25) * np.exp(-t / tau2)
    sig += (0.065 * brightness) * np.sin(3.985 * p1 + 0.6) * np.exp(-t / tau4)
    # Tiny warm wood-resonator sub-octave bloom for upper registers
    if freq >= 260.0:
        sig += 0.055 * np.sin(0.5 * p1) * np.exp(-t / 0.048)

    # Soft felt-mallet transient (2.5ms bandlimited wood tap)
    m_len = min(int(round(0.012 * SR)), n)
    if m_len > 8:
        tap = rng.standard_normal(m_len)
        center = float(np.clip(freq * 2.8, 900.0, 3800.0))
        tap = bandpass_1d(tap, center * 0.55, min(center * 1.45, 5800.0), order=2)
        t_m = np.arange(m_len, dtype=np.float64) / SR
        tap *= np.exp(-t_m / 0.0024) * raised_cosine_attack(m_len, 0.0007)
        tap_std = np.max(np.abs(tap)) + 1e-9
        sig[:m_len] += (tap / tap_std) * (0.075 * brightness)

    sig *= raised_cosine_attack(n, 0.0018)
    sig = lowpass_1d(sig, min(4600.0 + 1200.0 * brightness, 6500.0), order=2)
    sig = smooth_tail_fade(sig, 0.025)
    return pan_stereo(sig * vel * 0.42, pan=pan, haas_ms=0.38)


def synth_glass_bell(
    freq: float,
    dur: float = 2.2,
    vel: float = 1.0,
    airy: float = 1.0,
    tau: float = 0.72,
    pan: float = 0.0,
) -> np.ndarray:
    """Airy glass bell / Rhodes electric piano harmonic with gentle stereo motion."""
    n = int(round(dur * SR))
    t = np.arange(n, dtype=np.float64) / SR

    # Gentle L/R micro-detuning for warm studio sheen without chorus wobble
    detune_hz = 0.22
    out = np.zeros((n, 2), dtype=np.float64)
    for ch, sign in enumerate((-1.0, 1.0)):
        f = freq + sign * detune_hz
        # Smooth attack tine bloom
        env1 = np.exp(-t / tau)
        env2 = np.exp(-t / (tau * 0.44))
        env3 = np.exp(-t / (tau * 0.34))
        env5 = np.exp(-t / (tau * 0.16))

        s = 1.00 * np.sin(2.0 * math.pi * f * t) * env1
        s += 0.12 * np.sin(2.0 * math.pi * (2.0 * f) * t + 0.15) * env2
        # Soft 3rd harmonic (-18 dB = 0.125)
        s += 0.125 * np.sin(2.0 * math.pi * (3.0 * f) * t + 0.4) * env3
        # Delicate airy shimmer partial
        if 5.0 * f < 13500.0:
            s += (0.022 * airy) * np.sin(2.0 * math.pi * (5.0 * f) * t) * env5
        s *= raised_cosine_attack(n, 0.0032)
        s = lowpass_1d(s, 7200.0, order=2)
        out[:, ch] = s

    # Apply subtle stereo balance
    pan = float(np.clip(pan, -1.0, 1.0))
    angle = (pan + 1.0) * (math.pi * 0.25)
    out[:, 0] *= math.cos(angle) * math.sqrt(2.0)
    out[:, 1] *= math.sin(angle) * math.sqrt(2.0)
    out = smooth_tail_fade(out, 0.04)
    return out * vel * 0.28


def synth_warm_bass(
    freq: float,
    dur: float = 0.9,
    vel: float = 1.0,
    attack: float = 0.016,
    tau: float = 0.48,
    second_harm: float = 0.085,
) -> np.ndarray:
    """Clean, round mono warm sub/bass swell (zero distortion, zero mud)."""
    n = int(round(dur * SR))
    t = np.arange(n, dtype=np.float64) / SR
    env = raised_cosine_attack(n, attack) * np.exp(-t / tau)
    sig = np.sin(2.0 * math.pi * freq * t)
    sig += second_harm * np.sin(2.0 * math.pi * 2.0 * freq * t)
    sig = lowpass_1d(sig * env, max(240.0, freq * 3.4), order=2)
    sig = smooth_tail_fade(sig, 0.035)
    mono = sig * vel * 0.36
    return np.column_stack((mono, mono))


def synth_sub_drop(
    freq: float = 55.0,
    dur: float = 1.35,
    vel: float = 1.0,
) -> np.ndarray:
    """Signature Act 2 55 Hz warm cobalt sub-bass drop with gentle pitch settle."""
    n = int(round(dur * SR))
    t = np.arange(n, dtype=np.float64) / SR
    # Very gentle pitch settle 60 Hz -> 55 Hz over 55ms for tactile weight
    f_inst = freq + 5.0 * np.exp(-t / 0.038)
    phase = 2.0 * math.pi * np.cumsum(f_inst) / SR
    # Smooth fast attack (12ms) + clean rounded decay that finishes by 1.25s
    env = raised_cosine_attack(n, 0.012) * np.exp(-t / 0.42)
    # Extra smooth fade in final 0.22s so zero rumble leaks into breath dip
    fade_len = int(round(0.22 * SR))
    if fade_len < n:
        env[-fade_len:] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, fade_len)))
    sig = (np.sin(phase) + 0.08 * np.sin(2.0 * phase)) * env
    sig = lowpass_1d(sig, 180.0, order=2)
    mono = sig * vel * 0.52
    return np.column_stack((mono, mono))


def synth_airy_pad_chord(
    freqs: list[float],
    dur: float,
    attack: float = 0.28,
    release: float = 0.9,
    vel: float = 1.0,
    air_boost: float = 1.0,
) -> np.ndarray:
    """Velvet harmonic pad shimmer with subtle stereo drift & crystalline air."""
    n = int(round(dur * SR))
    t = np.arange(n, dtype=np.float64) / SR
    out = np.zeros((n, 2), dtype=np.float64)

    for idx, f in enumerate(freqs):
        weight = 1.0 / (1.0 + 0.14 * idx)
        spread = (idx - (len(freqs) - 1) * 0.5) * 0.18
        for ch, sign in enumerate((-1.0, 1.0)):
            det = sign * (0.28 + 0.05 * idx)
            lfo = 1.0 + 0.06 * np.sin(2.0 * math.pi * (0.35 + 0.07 * idx) * t + idx + ch)
            v = np.sin(2.0 * math.pi * (f + det) * t + 0.3 * idx)
            v += 0.14 * np.sin(2.0 * math.pi * (2.0 * (f + det)) * t + 0.7)
            if 3.0 * f < 10000.0:
                v += (0.055 * air_boost) * np.sin(2.0 * math.pi * (3.0 * (f + det)) * t)
            pan_gain = math.cos((np.clip(spread, -0.7, 0.7) + 1.0) * math.pi * 0.25) if ch == 0 else math.sin((np.clip(spread, -0.7, 0.7) + 1.0) * math.pi * 0.25)
            out[:, ch] += v * lfo * weight * pan_gain

    # Smooth macro envelope
    env = raised_cosine_attack(n, attack)
    rel = min(int(round(release * SR)), n)
    if rel > 1:
        env[-rel:] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, rel)))
    out *= env[:, None]
    out[:, 0] = lowpass_1d(out[:, 0], 6800.0, order=2)
    out[:, 1] = lowpass_1d(out[:, 1], 6800.0, order=2)
    norm = max(len(freqs) ** 0.65, 1.0)
    return out * (vel * 0.18 / norm)


# ---------------------------------------------------------------------------
# Micro-UI Tactile Foley Synthesizers (Apple / Linear / Tavotto style)
# ---------------------------------------------------------------------------
def sfx_pop(
    f_start: float = 280.0,
    f_end: float = 520.0,
    dur: float = 0.028,
    vel: float = 1.0,
    pan: float = 0.0,
) -> np.ndarray:
    """Quick pitch-swept soft wood-bubble pop (28ms, organic & crisp)."""
    n = max(int(round(dur * SR)), 32)
    t = np.arange(n, dtype=np.float64) / SR
    frac = t / max(dur, 1e-4)
    # Smooth concave exponential pitch sweep
    f_inst = f_start * ((f_end / f_start) ** (frac ** 0.72))
    phase = 2.0 * math.pi * np.cumsum(f_inst) / SR
    env = raised_cosine_attack(n, 0.0022) * np.exp(-t / (dur * 0.36))
    env = smooth_tail_fade(env, min(0.006, dur * 0.25))
    sig = (np.sin(phase) + 0.14 * np.sin(2.0 * phase + 0.3)) * env
    sig = lowpass_1d(sig, 3600.0, order=2)
    return pan_stereo(sig * vel * 0.36, pan=pan, haas_ms=0.25)


def sfx_click(
    vel: float = 1.0,
    bright: float = 1.0,
    pan: float = 0.0,
    rng: np.random.Generator | None = None,
) -> np.ndarray:
    """Crisp damped tactile UI switch click (14ms, Apple/Linear feel)."""
    if rng is None:
        rng = np.random.default_rng(202)
    dur = 0.015
    n = int(round(dur * SR))
    t = np.arange(n, dtype=np.float64) / SR

    # Crisp shaped bandpass noise micro-impulse (1.8kHz - 4.2kHz)
    noise = rng.standard_normal(n)
    imp = bandpass_1d(noise, 1800.0, min(4200.0 * bright, 6200.0), order=2)
    imp *= raised_cosine_attack(n, 0.0005) * np.exp(-t / 0.0022)
    imp /= (np.max(np.abs(imp)) + 1e-9)

    # Tiny damped switch resonance (2.5 kHz) + tactile low-mid wood body (480 Hz)
    res_hi = np.sin(2.0 * math.pi * (2450.0 * bright) * t) * np.exp(-t / 0.0019)
    res_lo = np.sin(2.0 * math.pi * 460.0 * t) * np.exp(-t / 0.0028)

    sig = (0.58 * imp + 0.34 * res_hi + 0.28 * res_lo) * raised_cosine_attack(n, 0.0004)
    sig = smooth_tail_fade(sig, 0.003)
    return pan_stereo(sig * vel * 0.34, pan=pan, haas_ms=0.15)


def sfx_lock_snap(
    vel: float = 1.0,
    pan: float = 0.0,
    rng: np.random.Generator | None = None,
) -> np.ndarray:
    """Soft magnetic lock snap (marquee release + floating toolbar pop)."""
    if rng is None:
        rng = np.random.default_rng(303)
    dur = 0.032
    n = int(round(dur * SR))
    t = np.arange(n, dtype=np.float64) / SR
    # Subtle downward-settling magnetic thock + bright micro-tick
    f_inst = 740.0 * np.exp(-t / 0.012) + 360.0
    phase = 2.0 * math.pi * np.cumsum(f_inst) / SR
    body = np.sin(phase) * raised_cosine_attack(n, 0.0012) * np.exp(-t / 0.0085)
    tick = sfx_click(vel=0.65, bright=1.15, pan=0.0, rng=rng)[:, 0]
    sig = body * 0.30
    sig[: len(tick)] += tick * 0.72
    sig = smooth_tail_fade(sig, 0.006)
    return pan_stereo(sig * vel, pan=pan, haas_ms=0.2)


def sfx_whoosh(
    dur: float = 0.35,
    f_lo: float = 200.0,
    f_hi: float = 900.0,
    f_end: float = 300.0,
    vel: float = 1.0,
    pan_start: float = -0.35,
    pan_end: float = 0.35,
    rng: np.random.Generator | None = None,
) -> np.ndarray:
    """Gentle low-mid swept pink-noise air whoosh (quiet, smooth, zero harsh hiss)."""
    if rng is None:
        rng = np.random.default_rng(404)
    n = int(round(dur * SR))
    t = np.arange(n, dtype=np.float64) / SR
    u = t / max(dur, 1e-4)

    # Crossfade across 5 overlapping bandpassed pink-noise bands for zipper-free sweep
    base = pink_noise(n, rng)
    centers = [
        f_lo,
        f_lo + 0.33 * (f_hi - f_lo),
        f_lo + 0.66 * (f_hi - f_lo),
        f_hi,
        f_end,
    ]
    # Sweep trajectory peaks near u = 0.45
    sweep_f = np.where(
        u < 0.45,
        f_lo + (f_hi - f_lo) * np.sin((u / 0.45) * math.pi * 0.5),
        f_end + (f_hi - f_end) * np.cos(((u - 0.45) / 0.55) * math.pi * 0.5),
    )

    bands = []
    band_freqs = np.geomspace(max(f_lo * 0.8, 120.0), min(f_hi * 1.15, 2200.0), 6)
    for fc in band_freqs:
        b = bandpass_1d(base, fc * 0.65, fc * 1.45, order=2)
        b /= (np.std(b) + 1e-9)
        bands.append(b)

    mono = np.zeros(n, dtype=np.float64)
    log_sweep = np.log(np.clip(sweep_f, 80.0, 4000.0))
    log_bands = np.log(band_freqs)
    sigma = (log_bands[-1] - log_bands[0]) / 4.2
    weight_sum = np.zeros(n, dtype=np.float64)
    for b, lb in zip(bands, log_bands):
        w = np.exp(-0.5 * ((log_sweep - lb) / max(sigma, 0.1)) ** 2)
        mono += b * w
        weight_sum += w
    mono /= (weight_sum + 1e-9)

    # Smooth breath envelope
    env = (np.sin(math.pi * u) ** 1.65)
    mono = lowpass_1d(mono * env, f_hi * 1.4, order=2)
    mono /= (np.max(np.abs(mono)) + 1e-9)

    # Dynamic stereo pan sweep matching camera pan
    pan_curve = pan_start + (pan_end - pan_start) * (0.5 - 0.5 * np.cos(math.pi * u))
    angle = (pan_curve + 1.0) * (math.pi * 0.25)
    out = np.zeros((n, 2), dtype=np.float64)
    out[:, 0] = mono * np.cos(angle)
    out[:, 1] = mono * np.sin(angle)
    return out * vel * 0.11  # Tasteful quiet air (~ -20 dBFS)


def sfx_tick_chime(
    freq: float,
    dur: float = 1.15,
    vel: float = 1.0,
    sparkle: float = 1.0,
    pan: float = 0.0,
    add_micro_click: bool = True,
    rng: np.random.Generator | None = None,
) -> np.ndarray:
    """Crystalline high bell chime (C6 / E6 / G6) with crisp precision onset."""
    if rng is None:
        rng = np.random.default_rng(505)
    n = int(round(dur * SR))
    t = np.arange(n, dtype=np.float64) / SR

    out = np.zeros((n, 2), dtype=np.float64)
    for ch, sign in enumerate((-1.0, 1.0)):
        f = freq + sign * 0.30
        s = 1.00 * np.sin(2.0 * math.pi * f * t) * np.exp(-t / 0.34)
        s += 0.22 * np.sin(2.0 * math.pi * (2.0 * f) * t + 0.1) * np.exp(-t / 0.12)
        if 3.0 * f < 14000.0:
            s += (0.08 * sparkle) * np.sin(2.0 * math.pi * (3.0 * f) * t) * np.exp(-t / 0.065)
        if 2.756 * f < 14000.0:
            # Subtle crystalline celesta/bell sheen
            s += (0.045 * sparkle) * np.sin(2.0 * math.pi * (2.756 * f) * t) * np.exp(-t / 0.05)
        # Subtle warm lower octave support so it never sounds thin/tinny
        s += 0.18 * np.sin(2.0 * math.pi * (0.5 * f) * t) * np.exp(-t / 0.26)
        s *= raised_cosine_attack(n, 0.0012)
        out[:, ch] = s

    if add_micro_click:
        clk = sfx_click(vel=0.45, bright=1.25, pan=0.0, rng=rng)
        m = min(len(clk), n)
        out[:m] += clk[:m] * 0.55

    pan = float(np.clip(pan, -1.0, 1.0))
    angle = (pan + 1.0) * (math.pi * 0.25)
    out[:, 0] *= math.cos(angle) * math.sqrt(2.0)
    out[:, 1] *= math.sin(angle) * math.sqrt(2.0)
    out = smooth_tail_fade(out, 0.04)
    return out * vel * 0.34


def sfx_soft_brush(vel: float = 1.0, pan: float = 0.0, rng: np.random.Generator | None = None) -> np.ndarray:
    """Whisper-quiet organic felt brush pulse (subtle groove pocket, zero EDM)."""
    if rng is None:
        rng = np.random.default_rng(606)
    dur = 0.042
    n = int(round(dur * SR))
    t = np.arange(n, dtype=np.float64) / SR
    noise = rng.standard_normal(n)
    sig = bandpass_1d(noise, 2600.0, 6200.0, order=2)
    sig *= raised_cosine_attack(n, 0.005) * np.exp(-t / 0.011)
    sig /= (np.max(np.abs(sig)) + 1e-9)
    return pan_stereo(sig * vel * 0.032, pan=pan, haas_ms=0.2)


# ---------------------------------------------------------------------------
# Studio Stereo Convolution Reverbs (Room & Airy Hall)
# ---------------------------------------------------------------------------
def build_stereo_ir(
    rt60: float,
    predelay_ms: float = 14.0,
    damping_hz: float = 4200.0,
    seed: int = 77,
) -> np.ndarray:
    """Synthesize a smooth, natural, decorrelated stereo room/hall impulse response."""
    rng = np.random.default_rng(seed)
    ir_len = int(round((rt60 * 1.25 + predelay_ms * 1e-3) * SR))
    t = np.arange(ir_len, dtype=np.float64) / SR
    pre = int(round(predelay_ms * 1e-3 * SR))
    ir = np.zeros((ir_len, 2), dtype=np.float64)

    # Natural early reflections (distinct L/R studio wall taps)
    early_l = [(0.011, 0.34), (0.019, -0.26), (0.029, 0.21), (0.041, -0.16), (0.056, 0.12)]
    early_r = [(0.013, 0.32), (0.023, -0.25), (0.033, 0.19), (0.046, -0.15), (0.061, 0.11)]
    for dt, amp in early_l:
        idx = int(round(dt * SR))
        if idx < ir_len:
            ir[idx, 0] += amp
    for dt, amp in early_r:
        idx = int(round(dt * SR))
        if idx < ir_len:
            ir[idx, 1] += amp

    # Diffused velvet-like stereo late tail with frequency-dependent damping
    tau_lo = rt60 / 6.9078
    tau_hi = (rt60 * 0.48) / 6.9078
    for ch in range(2):
        n_tail = ir_len - pre
        if n_tail <= 0:
            continue
        t_tail = np.arange(n_tail, dtype=np.float64) / SR
        w = rng.standard_normal(n_tail)
        lo = lowpass_1d(w, damping_hz * 0.45, order=2) * np.exp(-t_tail / tau_lo)
        hi = highpass_1d(lowpass_1d(w, damping_hz * 1.45, order=2), damping_hz * 0.45, order=2) * np.exp(-t_tail / tau_hi)
        # Smooth late tail onset (avoid lump right at predelay)
        onset = raised_cosine_attack(n_tail, 0.028)
        ir[pre:, ch] += (lo * 0.78 + hi * 0.32) * onset * 0.12

    # Remove DC & normalize IR energy
    for ch in range(2):
        ir[:, ch] = highpass_1d(ir[:, ch], 95.0, order=2)
    energy = math.sqrt(np.mean(np.sum(ir ** 2, axis=0)))
    if energy > 1e-12:
        ir /= energy
    return ir


def convolve_stereo(bus: np.ndarray, ir: np.ndarray) -> np.ndarray:
    """Fast FFT convolution of stereo bus with stereo IR, truncated to N_SAMPLES."""
    out = np.zeros_like(bus)
    for ch in range(2):
        conv = signal.fftconvolve(bus[:, ch], ir[:, ch], mode="full")
        out[:, ch] = conv[: len(bus)]
    return out


# ---------------------------------------------------------------------------
# Breath-Dip Envelope & Transparent Mastering Limiter
# ---------------------------------------------------------------------------
def build_breath_dip_envelope(n: int) -> np.ndarray:
    """Smooth musical breath dip creating < -42 dB near-silence across 13.45s-14.05s."""
    t = np.arange(n, dtype=np.float64) / SR
    env = np.ones(n, dtype=np.float64)
    # Keep whisper-subtle natural room tail (~ -44 dB RMS) rather than dead digital vacuum
    floor = 0.012

    # Smooth fade down: 13.15s -> 13.45s
    m_down = (t >= 13.15) & (t < 13.45)
    u_down = (t[m_down] - 13.15) / (13.45 - 13.15)
    env[m_down] = floor + (1.0 - floor) * 0.5 * (1.0 + np.cos(math.pi * u_down))

    # Deep silent breath hold: 13.45s -> 14.06s
    m_hold = (t >= 13.45) & (t < 14.06)
    env[m_hold] = floor

    # Crisp natural recovery right before Act 3 drops in: 14.06s -> 14.18s
    m_up = (t >= 14.06) & (t < 14.18)
    u_up = (t[m_up] - 14.06) / (14.18 - 14.06)
    env[m_up] = floor + (1.0 - floor) * 0.5 * (1.0 - np.cos(math.pi * u_up))
    return env


def transparent_soft_limit(stereo: np.ndarray, ceiling_dbfs: float = -1.5) -> np.ndarray:
    """Gentle peak-controlled soft limiter + exact normalization to ceiling_dbfs."""
    # Gentle soft-knee compression only on extreme micro-transients (> 0.80)
    peak_raw = float(np.max(np.abs(stereo)))
    if peak_raw < 1e-12:
        return stereo
    # Scale nominally so 99.95th percentile sits cleanly, then soft-clip tiny spikes
    target_lin = 10.0 ** (ceiling_dbfs / 20.0)  # -1.5 dBFS -> 0.841395
    x = stereo / peak_raw * (target_lin * 1.08)

    # Smooth soft knee above knee = 0.72 * target_lin
    knee = 0.74 * target_lin
    mag = np.abs(x)
    over = np.maximum(mag - knee, 0.0)
    headroom = target_lin - knee
    compressed_mag = knee + headroom * np.tanh(over / max(headroom, 1e-6))
    y = np.where(mag > knee, np.sign(x) * compressed_mag, x)

    # Exact final peak normalization to TARGET_PEAK_DBFS
    final_peak = float(np.max(np.abs(y)))
    if final_peak > 1e-12:
        y = y * (target_lin / final_peak)
    return y


# ---------------------------------------------------------------------------
# Master Arrangement & Synthesis (33.000s Exact Timeline)
# ---------------------------------------------------------------------------
def render_soundtrack() -> np.ndarray:
    rng = np.random.default_rng(42)

    # Dedicated stereo mixing buses
    music_bus = np.zeros((N_SAMPLES, 2), dtype=np.float64)    # Marimba / plucks
    bell_bus = np.zeros((N_SAMPLES, 2), dtype=np.float64)     # Airy bells & pads (lush hall)
    sub_bus = np.zeros((N_SAMPLES, 2), dtype=np.float64)      # Pure mono bass / sub (dry!)
    sfx_bus = np.zeros((N_SAMPLES, 2), dtype=np.float64)      # Tactile UI foley (mostly dry)
    sfx_reverb_send = np.zeros((N_SAMPLES, 2), dtype=np.float64)

    # =========================================================================
    # ACT 1: 0.00s - 12.10s (Light Start -> Accelerating Chaos -> Frosted Freeze)
    # =========================================================================

    # 0.50s: Delicate, airy warm C5 + G5 opening pluck as paper card & bubble land
    add_stereo(music_bus, synth_marimba(note_hz("C5"), 1.35, vel=0.58, brightness=0.82, pan=-0.16, rng=rng), 0.50)
    add_stereo(music_bus, synth_marimba(note_hz("G5"), 1.35, vel=0.50, brightness=0.88, pan=0.18, rng=rng), 0.515)
    add_stereo(bell_bus, synth_glass_bell(note_hz("C5"), 2.0, vel=0.28, airy=0.85, tau=0.78, pan=0.0), 0.50)
    add_stereo(sub_bus, synth_warm_bass(note_hz("C3"), 1.4, vel=0.24, attack=0.04, tau=0.62), 0.50)

    # 1.57s: Delicate soft breathing echo
    add_stereo(music_bus, synth_marimba(note_hz("E5"), 0.95, vel=0.32, brightness=0.75, pan=0.26, rng=rng), 1.57)

    # 2.50s - 10.20s: Minimal sparse pentatonic plucks gradually tightening & rising in energy
    act1_plucks = [
        # (time, note, vel, pan, brightness)
        (2.50, "G4", 0.52, -0.22, 0.82),
        (3.18, "C5", 0.58,  0.18, 0.88),
        (3.92, "D5", 0.62, -0.25, 0.90),
        (4.65, "E5", 0.66,  0.22, 0.94),
        (5.32, "G4", 0.68, -0.18, 0.94),
        (5.95, "A4", 0.74,  0.24, 0.98),
        (6.55, "C5", 0.78, -0.28, 1.02),
        (7.10, "D5", 0.82,  0.26, 1.04),
        (7.60, "E5", 0.86, -0.30, 1.08),
        (8.08, "G5", 0.90,  0.30, 1.10),
        (8.42, "E5", 0.88, -0.20, 1.10),
        (8.72, "A5", 0.94,  0.32, 1.14),
        (9.04, "G5", 0.94, -0.32, 1.14),
        (9.38, "E5", 0.96,  0.28, 1.16),
        (9.72, "D5", 0.98, -0.26, 1.16),
        (10.05, "A5", 1.02, 0.22, 1.18),
    ]
    for t_note, pitch, v, p, br in act1_plucks:
        add_stereo(
            music_bus,
            synth_marimba(note_hz(pitch), 0.75, vel=v, brightness=br, decay_scale=0.86, pan=p, rng=rng),
            t_note,
        )

    # Steadily building warm bass foundation under Act 1 chaos
    act1_bass = [
        (3.18, "C3", 0.34, 0.95),
        (4.65, "G2", 0.42, 0.90),
        (6.05, "A2", 0.50, 0.85),
        (7.20, "F2", 0.58, 0.82),
        (8.18, "G2", 0.66, 0.80),
        (9.20, "A2", 0.74, 0.80),
    ]
    for t_b, pitch, v, d in act1_bass:
        add_stereo(sub_bus, synth_warm_bass(note_hz(pitch), d, vel=v, attack=0.022, tau=0.48), t_b)

    # EXACT 14 chaos card pop SFX with gentle ascending pitch tension!
    chaos_pop_times = [
        2.70, 3.60, 4.40, 5.10, 5.80, 6.40, 7.00,
        7.50, 8.00, 8.45, 8.85, 9.25, 9.60, 9.95,
    ]
    for i, t_pop in enumerate(chaos_pop_times):
        prog = i / (len(chaos_pop_times) - 1)  # 0.0 -> 1.0
        # Gentle ascending pitch curve across the 14 pops
        pitch_mult = 0.88 + 0.56 * (prog ** 1.15)
        f0 = 270.0 * pitch_mult
        f1 = 505.0 * pitch_mult
        vel_pop = 0.74 + 0.46 * prog
        pan_pop = (-1.0 if i % 2 == 0 else 1.0) * (0.18 + 0.26 * ((i % 3) / 2.0))
        pop_sig = sfx_pop(f_start=f0, f_end=f1, dur=0.028 - 0.004 * prog, vel=vel_pop, pan=pan_pop)
        add_stereo(sfx_bus, pop_sig, t_pop)
        add_stereo(sfx_reverb_send, pop_sig, t_pop, gain=0.14)

        # Tiny tactile click overlay on the rapid final 5 pops for razor-sharp articulation
        if i >= 9:
            clk = sfx_click(vel=0.38 + 0.20 * prog, bright=1.0 + 0.2 * prog, pan=pan_pop, rng=rng)
            add_stereo(sfx_bus, clk, t_pop)

    # 10.60s: Soft low-pass hush whoosh + calm A4 sustained chord as frosted veil locks
    hush = sfx_whoosh(
        dur=0.46, f_lo=520.0, f_hi=640.0, f_end=150.0,
        vel=1.05, pan_start=0.0, pan_end=0.0, rng=rng,
    )
    add_stereo(sfx_bus, hush, 10.56)
    add_stereo(
        bell_bus,
        synth_airy_pad_chord(
            [note_hz("A3"), note_hz("E4"), note_hz("A4"), note_hz("C5"), note_hz("E5")],
            dur=1.48, attack=0.16, release=0.30, vel=0.78, air_boost=0.8,
        ),
        10.60,
    )
    add_stereo(bell_bus, synth_glass_bell(note_hz("A4"), 1.45, vel=0.48, airy=0.75, tau=0.68, pan=0.0), 10.62)
    add_stereo(sub_bus, synth_warm_bass(note_hz("A2"), 1.38, vel=0.44, attack=0.08, tau=0.65), 10.60)

    # =========================================================================
    # ACT 2: 12.10s - 14.20s (Cobalt Paradigm Flip + Silent Breath!)
    # =========================================================================

    # 12.12s: Signature 55 Hz warm sub-bass drop + crisp crystalline C6 + G5 chime!
    add_stereo(sub_bus, synth_sub_drop(freq=55.0, dur=1.28, vel=1.22), 12.12)
    c6_chime = sfx_tick_chime(note_hz("C6"), dur=1.25, vel=0.88, sparkle=1.15, pan=0.08, add_micro_click=True, rng=rng)
    g5_chime = synth_glass_bell(note_hz("G5"), dur=1.20, vel=0.68, airy=1.05, tau=0.52, pan=-0.12)
    c5_warm = synth_glass_bell(note_hz("C5"), dur=1.15, vel=0.46, airy=0.75, tau=0.48, pan=0.0)
    add_stereo(sfx_bus, c6_chime, 12.12, gain=0.76)
    add_stereo(bell_bus, c6_chime, 12.12, gain=0.32)
    add_stereo(bell_bus, g5_chime, 12.12)
    add_stereo(bell_bus, c5_warm, 12.13)
    # Breath dip 13.45s - 14.05s is sculpted cleanly post-reverb by build_breath_dip_envelope()!

    # =========================================================================
    # ACT 3 & ACT 4: 14.20s - 29.70s (Uplifting 112 BPM Pluck Groove + UI Foley)
    # =========================================================================
    # Chord progression: C -> G -> Am -> F | C -> G -> F/C (7.25 bars from 14.20s to 29.40s)
    groove_start = 14.20

    # 7-bar uplifting pentatonic marimba patterns (8 eighth-note steps per bar)
    bars_spec = [
        # Bar 0 (14.20 - 16.34s): C Major (Macro 1: Zotero PDF)
        ("C3", "C2", ["C5", "E5", "G5", "A5", "G5", "E5", "C5", "D5"], 1.18),
        # Bar 1 (16.34 - 18.49s): G Major (Macro 1 -> Pan to Macro 2)
        ("G2", "G2", ["D5", "G5", "A5", "G5", "E5", "D5", "G5", "E5"], 1.24),
        # Bar 2 (18.49 - 20.63s): A Minor 7 (Macro 2: Scholar Radar)
        ("A2", "A1", ["C5", "E5", "A5", "G5", "E5", "C5", "D5", "E5"], 1.28),
        # Bar 3 (20.63 - 22.77s): F Major 9 (Macro 3: Lab SOP)
        ("F2", "F2", ["C5", "D5", "E5", "G5", "A5", "G5", "E5", "D5"], 1.30),
        # Bar 4 (22.77 - 24.91s): C Major (Act 4 Full Workbench Reveal — fuller & brighter!)
        ("C3", "C2", ["C5", "G5", "E5", "A5", "C6", "A5", "G5", "E5"], 1.38),
        # Bar 5 (24.91 - 27.06s): G -> Am lift (Climax Triple Checkmark Peak -> Timeline entry)
        ("G2", "G2", ["D5", "G5", "A5", "G5", "E5", None, "D5", "E5"], 1.25),
        # Bar 6 (27.06 - 29.20s): Fmaj9 -> Cmaj9 calm landing (180-Day Timeline -> Accepted!)
        ("F2", "C2", ["C5", "E5", "G5", None, "A5", "G5", "E5", None], 0.96),
    ]

    for bar_idx, (bass_note, sub_accent, steps, bar_energy) in enumerate(bars_spec):
        bar_t = groove_start + bar_idx * 4.0 * BEAT

        # Warm round bass on downbeat (beat 0) and gentle pulse on beat 2.5 (syncopated lift)
        add_stereo(
            sub_bus,
            synth_warm_bass(note_hz(bass_note), dur=1.25, vel=0.72 * bar_energy, attack=0.015, tau=0.58),
            bar_t,
        )
        if bar_idx < 6:
            # Gentle warm octave/fifth bass bounce on beat 2.0
            mid_bass = bass_note if bar_idx != 5 else "A2"
            add_stereo(
                sub_bus,
                synth_warm_bass(note_hz(mid_bass), dur=0.95, vel=0.52 * bar_energy, attack=0.018, tau=0.42),
                bar_t + 2.0 * BEAT,
            )
            # Subtle warm sub weight on bar 0 & bar 4 downbeats
            if bar_idx in (0, 4):
                add_stereo(
                    sub_bus,
                    synth_warm_bass(note_hz(sub_accent), dur=1.1, vel=0.44 * bar_energy, attack=0.02, tau=0.45, second_harm=0.04),
                    bar_t,
                )

        # Gentle airy Rhodes/glass chord swell on downbeats for lush studio glue
        chord_voicings = [
            ["C4", "G4", "E5"],
            ["B3", "G4", "D5"],
            ["A3", "E4", "C5"],
            ["F3", "C4", "A4"],
            ["C4", "G4", "E5"],
            ["G3", "D4", "B4"],
            ["F3", "C4", "G4"],
        ]
        for ci, cn in enumerate(chord_voicings[bar_idx]):
            add_stereo(
                bell_bus,
                synth_glass_bell(
                    note_hz(cn),
                    dur=1.9,
                    vel=0.30 * bar_energy,
                    airy=0.85,
                    tau=0.72,
                    pan=(ci - 1) * 0.28,
                ),
                bar_t + ci * 0.012,
            )

        # 8 eighth-note marimba plucks + delicate organic off-beat felt brush pocket
        for step_idx, pitch in enumerate(steps):
            t_step = bar_t + step_idx * HALF_BEAT
            if t_step >= 29.35:
                continue
            if pitch is not None:
                # Natural human-like groove accentuation (beats 1 & 3 slightly stronger)
                accent = 1.00 if step_idx in (0, 4) else (0.82 if step_idx in (2, 6) else 0.68)
                pan_step = ((step_idx % 4) - 1.5) * 0.20
                br_step = 0.92 + 0.16 * accent + (0.08 if bar_idx == 4 else 0.0)
                add_stereo(
                    music_bus,
                    synth_marimba(
                        note_hz(pitch),
                        dur=0.78,
                        vel=0.82 * bar_energy * accent,
                        brightness=br_step,
                        decay_scale=0.92 if bar_idx < 6 else 1.15,
                        pan=pan_step,
                        rng=rng,
                    ),
                    t_step,
                )
                # Subtle harmonic doubling an octave below on beat 1 for rich body
                if step_idx == 0 and bar_idx < 6:
                    low_p = pitch[:-1] + str(int(pitch[-1]) - 1)
                    add_stereo(
                        music_bus,
                        synth_marimba(
                            note_hz(low_p),
                            dur=0.85,
                            vel=0.45 * bar_energy,
                            brightness=0.72,
                            pan=-pan_step * 0.5,
                            rng=rng,
                        ),
                        t_step,
                    )

            # Whisper-quiet organic felt brush on off-beats (steps 1, 3, 5, 7) during active groove
            if step_idx % 2 == 1 and bar_idx < 6:
                add_stereo(
                    sfx_bus,
                    sfx_soft_brush(vel=0.75 * bar_energy, pan=0.14 if step_idx in (1, 5) else -0.14, rng=rng),
                    t_step,
                )

    # Final gentle resolving pluck right at 29.20s leading smoothly into Act 5
    add_stereo(music_bus, synth_marimba(note_hz("G5"), 1.0, vel=0.46, brightness=0.80, decay_scale=1.2, pan=0.15, rng=rng), 29.20)

    # -------------------------------------------------------------------------
    # Exact Frame-Synced UI Foley Hits (14.70s - 28.20s)
    # -------------------------------------------------------------------------
    def place_sfx(sig: np.ndarray, t_sec: float, dry: float = 1.0, wet: float = 0.15) -> None:
        add_stereo(sfx_bus, sig, t_sec, gain=dry)
        if wet > 0.0:
            add_stereo(sfx_reverb_send, sig, t_sec, gain=wet)

    # 14.70s: subtle mouse-down click (marquee drag start)
    place_sfx(sfx_click(vel=0.72, bright=0.90, pan=-0.22, rng=rng), 14.70, dry=1.0, wet=0.10)

    # 15.55s: soft lock snap (marquee release + floating toolbar pop)
    place_sfx(sfx_lock_snap(vel=0.95, pan=-0.08, rng=rng), 15.55, dry=1.0, wet=0.14)
    place_sfx(sfx_pop(f_start=340.0, f_end=620.0, dur=0.025, vel=0.58, pan=0.04), 15.565, dry=1.0, wet=0.16)

    # 16.05s: crisp tactile click (问 Codex)
    place_sfx(sfx_click(vel=1.05, bright=1.18, pan=0.12, rng=rng), 16.05, dry=1.0, wet=0.12)

    # 17.25s: bright emerald confirmation chime E5 -> B5 (✓ 已写回 Zotero)
    place_sfx(sfx_tick_chime(note_hz("E5"), dur=0.85, vel=0.78, sparkle=0.95, pan=0.16, add_micro_click=True, rng=rng), 17.25, dry=0.92, wet=0.26)
    place_sfx(sfx_tick_chime(note_hz("B5"), dur=1.05, vel=0.88, sparkle=1.10, pan=0.22, add_micro_click=False, rng=rng), 17.34, dry=0.92, wet=0.30)

    # 18.05s: smooth air whoosh (camera right pan to Scholar Radar)
    place_sfx(
        sfx_whoosh(dur=0.36, f_lo=200.0, f_hi=900.0, f_end=300.0, vel=1.0, pan_start=-0.42, pan_end=0.42, rng=rng),
        18.05, dry=0.95, wet=0.18,
    )

    # 19.10s: subtle card pop (Nature · 1区 Top)
    place_sfx(sfx_pop(f_start=310.0, f_end=580.0, dur=0.028, vel=0.86, pan=0.0), 19.10, dry=1.0, wet=0.16)

    # 19.75s: crisp click (译为中文) + subtle shimmer cascade (19.90s - 20.40s heatmap lighting up)
    place_sfx(sfx_click(vel=1.02, bright=1.20, pan=0.14, rng=rng), 19.75, dry=1.0, wet=0.12)
    shimmer_notes = ["E5", "G5", "A5", "C6", "D6", "E6", "G6", "A6"]
    for si, sn in enumerate(shimmer_notes):
        st = 19.90 + si * (0.50 / (len(shimmer_notes) - 1))
        span = -0.36 + 0.72 * (si / (len(shimmer_notes) - 1))
        sh_sig = sfx_tick_chime(
            note_hz(sn), dur=0.45, vel=0.34 + 0.03 * si, sparkle=0.85, pan=span, add_micro_click=False, rng=rng,
        )
        add_stereo(sfx_bus, sh_sig, st, gain=0.58)
        add_stereo(bell_bus, sh_sig, st, gain=0.36)

    # 21.02s: smooth air whoosh (camera right pan to Lab SOP)
    place_sfx(
        sfx_whoosh(dur=0.35, f_lo=200.0, f_hi=900.0, f_end=300.0, vel=1.0, pan_start=-0.42, pan_end=0.42, rng=rng),
        21.02, dry=0.95, wet=0.18,
    )

    # 21.65s: crisp checkbox tick (SOP step checked)
    place_sfx(sfx_click(vel=1.05, bright=1.25, pan=-0.20, rng=rng), 21.65, dry=1.0, wet=0.12)
    place_sfx(sfx_tick_chime(note_hz("G6"), dur=0.38, vel=0.46, sparkle=1.0, pan=-0.18, add_micro_click=False, rng=rng), 21.655, dry=0.90, wet=0.20)

    # 22.15s: clean double pop + chime (@ chips + ✓ 质控通过)
    place_sfx(sfx_pop(f_start=320.0, f_end=590.0, dur=0.026, vel=0.88, pan=0.08), 22.15, dry=1.0, wet=0.15)
    place_sfx(sfx_pop(f_start=390.0, f_end=700.0, dur=0.025, vel=0.92, pan=0.22), 22.23, dry=1.0, wet=0.15)
    place_sfx(sfx_tick_chime(note_hz("E6"), dur=0.75, vel=0.68, sparkle=1.05, pan=0.26, add_micro_click=False, rng=rng), 22.33, dry=0.90, wet=0.28)

    # 22.82s: clean pull-back air whoosh (zoom out to full Orion Studio workbench)
    place_sfx(
        sfx_whoosh(dur=0.38, f_lo=210.0, f_hi=840.0, f_end=260.0, vel=1.08, pan_start=0.0, pan_end=0.0, rng=rng),
        22.82, dry=0.95, wet=0.20,
    )

    # 24.10s: crisp pill click (Local-First · MCP)
    place_sfx(sfx_click(vel=1.05, bright=1.22, pan=0.0, rng=rng), 24.10, dry=1.0, wet=0.14)
    place_sfx(sfx_tick_chime(note_hz("E6"), dur=0.45, vel=0.42, sparkle=0.95, pan=0.0, add_micro_click=False, rng=rng), 24.105, dry=0.85, wet=0.22)

    # 25.10s / 25.40s / 25.70s — CLIMAX TRIPLE CHECKMARK CHIME!
    # 3 razor-crisp ascending crystalline bells (C6 -> E6 -> G6), single loudest peak of the film!
    triple_hits = [
        (25.10, "C6", "C5", 1.15, -0.14),
        (25.40, "E6", "E5", 1.28,  0.00),
        (25.70, "G6", "G5", 1.48,  0.14),
    ]
    for t_hit, hi_note, body_note, v_hit, p_hit in triple_hits:
        chime_hi = sfx_tick_chime(
            note_hz(hi_note), dur=1.35, vel=v_hit, sparkle=1.35, pan=p_hit, add_micro_click=True, rng=rng,
        )
        chime_body = synth_glass_bell(
            note_hz(body_note), dur=1.25, vel=0.52 * (v_hit / 1.3), airy=1.1, tau=0.58, pan=p_hit * 0.6,
        )
        add_stereo(sfx_bus, chime_hi, t_hit, gain=0.92)
        add_stereo(bell_bus, chime_hi, t_hit, gain=0.40)
        add_stereo(bell_bus, chime_body, t_hit, gain=0.72)
    # Extra crowning C7 crystalline halo on the 3rd check (25.70s)
    add_stereo(
        bell_bus,
        sfx_tick_chime(note_hz("C7"), dur=1.2, vel=0.52, sparkle=1.2, pan=0.0, add_micro_click=False, rng=rng),
        25.705,
        gain=0.60,
    )

    # 26.25s: soft airy transition swell into 180-Day Timeline
    place_sfx(
        sfx_whoosh(dur=0.42, f_lo=190.0, f_hi=780.0, f_end=280.0, vel=1.05, pan_start=-0.15, pan_end=0.15, rng=rng),
        26.25, dry=0.92, wet=0.22,
    )
    add_stereo(
        bell_bus,
        synth_airy_pad_chord(
            [note_hz("C4"), note_hz("G4"), note_hz("D5")],
            dur=1.45, attack=0.24, release=0.65, vel=0.56, air_boost=0.9,
        ),
        26.22,
    )

    # 28.20s: warm resolved major-9th bell (C5 + E5 + G5 + D6) as Timeline locks onto ✓ 已录用!
    # Poised and warm (~ -4 dBFS peak, intentionally gentler than the 25.70s climax peak)
    maj9_notes = [("C5", -0.22, 0.000, 0.62), ("E5", -0.07, 0.015, 0.58), ("G5", 0.08, 0.030, 0.60), ("D6", 0.22, 0.045, 0.56)]
    for mn, mp, moff, mv in maj9_notes:
        add_stereo(bell_bus, synth_glass_bell(note_hz(mn), dur=2.1, vel=mv, airy=1.15, tau=0.82, pan=mp), 28.20 + moff)
    place_sfx(sfx_tick_chime(note_hz("D6"), dur=1.05, vel=0.52, sparkle=1.1, pan=0.16, add_micro_click=True, rng=rng), 28.20, dry=0.75, wet=0.32)
    add_stereo(sub_bus, synth_warm_bass(note_hz("C2"), dur=1.55, vel=0.50, attack=0.025, tau=0.72, second_harm=0.09), 28.20)

    # =========================================================================
    # ACT 5: 29.70s - 33.00s (Calm Dark Outro Fade)
    # =========================================================================
    # 29.75s: Warm C-major airy pad harmonic shimmer (C4 + G4 + D5 + E5 + B5)
    # plus crystalline high-air halo smoothly fading to exact 0.0 by 32.95s
    outro_pad = synth_airy_pad_chord(
        [note_hz("C4"), note_hz("G4"), note_hz("D5"), note_hz("E5"), note_hz("B5")],
        dur=3.18, attack=0.28, release=1.95, vel=0.82, air_boost=1.45,
    )
    add_stereo(bell_bus, outro_pad, 29.75)

    # Airy glass shimmer harmonics (gives Tavotto's glistening ~2kHz high-air dark outro fade)
    add_stereo(bell_bus, synth_glass_bell(note_hz("B5"), dur=2.95, vel=0.46, airy=1.45, tau=1.08, pan=-0.26), 29.77)
    add_stereo(bell_bus, synth_glass_bell(note_hz("E6"), dur=2.90, vel=0.42, airy=1.45, tau=1.00, pan=0.26), 29.81)
    add_stereo(bell_bus, synth_glass_bell(note_hz("G6"), dur=2.75, vel=0.34, airy=1.40, tau=0.90, pan=0.0), 29.85)
    add_stereo(bell_bus, synth_glass_bell(note_hz("D7"), dur=2.40, vel=0.18, airy=1.35, tau=0.75, pan=-0.12), 29.90)
    add_stereo(sub_bus, synth_warm_bass(note_hz("C2"), dur=2.10, vel=0.22, attack=0.16, tau=0.82, second_harm=0.05), 29.75)

    # =========================================================================
    # Stereo Convolution Reverb & Clean Bus Summing
    # =========================================================================
    room_ir = build_stereo_ir(rt60=1.05, predelay_ms=12.0, damping_hz=4400.0, seed=77)
    hall_ir = build_stereo_ir(rt60=2.15, predelay_ms=22.0, damping_hz=5200.0, seed=88)

    music_wet = convolve_stereo(music_bus + sfx_reverb_send, room_ir)
    bell_wet = convolve_stereo(bell_bus, hall_ir)

    # Sum buses with clean studio wet/dry balance
    mix = (
        music_bus * 0.90
        + music_wet * 0.30
        + bell_bus * 0.78
        + bell_wet * 0.44
        + sub_bus * 0.94
        + sfx_bus * 1.00
    )

    # Causal 22 Hz DC-blocker highpass (protects headroom without pre-ringing)
    for ch in range(2):
        mix[:, ch] = highpass_1d(mix[:, ch], 22.0, order=2)

    # Apply smooth musical breath-dip envelope across 13.45s - 14.05s (< -40 dB!)
    breath_env = build_breath_dip_envelope(N_SAMPLES)
    mix *= breath_env[:, None]

    # Gentle intro fade-in (0.00s - 0.03s) and smooth cosine outro fade to exact 0.0 by 32.95s
    fade_in_n = int(round(0.03 * SR))
    mix[:fade_in_n] *= (0.5 * (1.0 - np.cos(np.linspace(0.0, math.pi, fade_in_n))))[:, None]

    # Smooth outro cosine fade from 30.85s -> 32.94s, exact zero from 32.94s -> 33.00s
    f0 = int(round(30.85 * SR))
    f1 = int(round(32.94 * SR))
    u_out = np.linspace(0.0, 1.0, f1 - f0)
    mix[f0:f1] *= (0.5 * (1.0 + np.cos(math.pi * u_out)))[:, None]
    mix[f1:] = 0.0

    # Transparent peak limiting & normalization to exact -1.5 dBFS
    master = transparent_soft_limit(mix, ceiling_dbfs=TARGET_PEAK_DBFS)
    # Re-enforce true 0.0 silence after 32.95s
    master[int(round(32.95 * SR)) :] = 0.0
    return master


def write_wav_16bit(path: Path, stereo: np.ndarray, sr: int = SR) -> None:
    """Write float64 stereo [-1, 1] array to 16-bit PCM WAV with quiet TPDF dither."""
    path.parent.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(999)
    # 1-LSB TPDF dither gated off where signal is already true digital silence
    active = np.max(np.abs(stereo), axis=1, keepdims=True) > 1e-6
    dither = (rng.uniform(-0.5, 0.5, stereo.shape) + rng.uniform(-0.5, 0.5, stereo.shape)) / 32768.0
    dithered = np.where(active, stereo + dither, 0.0)
    pcm = np.clip(np.round(dithered * 32767.0), -32768, 32767).astype("<i2")

    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


def analyze_audio(stereo: np.ndarray) -> None:
    """Print detailed verification metrics across all 4 arcs and key sync points."""
    n = len(stereo)
    dur = n / SR
    peak = float(np.max(np.abs(stereo)))
    peak_db = 20.0 * math.log10(max(peak, 1e-12))
    has_nan = bool(np.isnan(stereo).any() or np.isinf(stereo).any())

    def seg_rms_db(t0: float, t1: float) -> float:
        i0 = max(0, int(round(t0 * SR)))
        i1 = min(n, int(round(t1 * SR)))
        seg = stereo[i0:i1]
        rms = float(np.sqrt(np.mean(seg ** 2)))
        return 20.0 * math.log10(max(rms, 1e-12))

    def seg_peak_db(t0: float, t1: float) -> float:
        i0 = max(0, int(round(t0 * SR)))
        i1 = min(n, int(round(t1 * SR)))
        pk = float(np.max(np.abs(stereo[i0:i1])))
        return 20.0 * math.log10(max(pk, 1e-12))

    print(f"Samples     : {n} ({dur:.6f}s @ {SR} Hz, 2ch)")
    print(f"NaN / Inf   : {has_nan}")
    print(f"Peak        : {peak:.6f} ({peak_db:.2f} dBFS)")
    print(f"Overall RMS : {seg_rms_db(0.0, 33.0):.2f} dBFS")
    print("-" * 62)
    segments = [
        ("Act 1a Opening (0.00-2.50s)",      0.00,  2.50),
        ("Act 1b Chaos   (2.50-10.50s)",     2.50, 10.50),
        ("Act 1c Freeze  (10.60-12.10s)",   10.60, 12.10),
        ("Act 2a Drop    (12.10-13.30s)",   12.10, 13.30),
        ("Act 2b BREATH  (13.50-14.00s)",   13.50, 14.00),
        ("Act 3  Macro   (14.20-22.80s)",   14.20, 22.80),
        ("Act 4a Climax  (25.05-26.00s)",   25.05, 26.00),
        ("Act 4b Closure (26.20-29.70s)",   26.20, 29.70),
        ("Act 5a Outro   (29.70-32.50s)",   29.70, 32.50),
        ("Act 5b Silence (32.50-33.00s)",   32.50, 33.00),
        ("Tail True Zero (32.95-33.00s)",   32.95, 33.00),
    ]
    for label, a, b in segments:
        print(f"  {label:<32} RMS = {seg_rms_db(a, b):6.2f} dBFS | Peak = {seg_peak_db(a, b):6.2f} dBFS")


def main() -> None:
    master = render_soundtrack()
    write_wav_16bit(OUTPUT_WAV, master, sr=SR)
    print(f"Wrote WAV -> {OUTPUT_WAV} ({os.path.getsize(OUTPUT_WAV):,} bytes)")
    analyze_audio(master)


if __name__ == "__main__":
    main()
