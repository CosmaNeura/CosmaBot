"""Rank comparable VAD/runtime receipts using the proposed §3.8 margins."""

from collections.abc import Mapping
from dataclasses import astuple, dataclass
from math import isfinite

VADS = frozenset({"silero", "webrtc", "marblenet", "segmentation"})
RUNTIMES = frozenset({"sherpa-onnx", "fluidaudio", "fluidaudio-no-silero"})
FLAGGED = frozenset({"silero", "sherpa-onnx", "fluidaudio"})


@dataclass(frozen=True, order=True)
class Measurement:
    wer: float
    missed_speech: float
    false_speech: float
    first_text_s: float
    note_ready_s: float
    peak_gb: float


def _beats_unflagged(candidate: Measurement, baseline: Measurement) -> bool:
    wer_gain = round(baseline.wer - candidate.wer, 12)
    miss_gain = round(baseline.missed_speech - candidate.missed_speech, 12)
    false_speech_loss = round(candidate.false_speech - baseline.false_speech, 12)
    if wer_gain <= -0.005 or miss_gain <= -0.02 or false_speech_loss >= 0.02:
        return False
    if wer_gain >= 0.005 or miss_gain >= 0.02:
        return True
    for new, old in (
        (candidate.first_text_s, baseline.first_text_s),
        (candidate.note_ready_s, baseline.note_ready_s),
        (candidate.peak_gb, baseline.peak_gb),
    ):
        if old > 0 and new <= 0.8 * old:
            return True
    return False


def choose_component(
    expected: frozenset[str], measured: Mapping[str, Measurement], *, peak_cap_gb: float
) -> str | None:
    """Rank one controlled race. Missing arms or an absent control leave it undecided."""
    if not expected or not expected <= (VADS | RUNTIMES) or (
        expected & VADS and expected & RUNTIMES
    ):
        raise ValueError("Declare one race with known components")
    if peak_cap_gb not in (1.5, 3):
        raise ValueError("Use the T1 phone or M5 memory cap")
    if measured.keys() - expected:
        raise ValueError("Unexpected component in race")
    for value in measured.values():
        if any(isinstance(n, bool) or not isfinite(n) or n < 0 for n in astuple(value)):
            raise ValueError("Race measurements must be finite and nonnegative")
        if value.missed_speech > 1 or value.false_speech > 1:
            raise ValueError("Speech detection rates must be fractions")
    if measured.keys() != expected:
        return None

    ranked = sorted((value, name) for name, value in measured.items() if value.peak_gb <= peak_cap_gb)
    baseline = next(((value, name) for value, name in ranked if name not in FLAGGED), None)
    if baseline is None:
        return None
    for value, name in ranked:
        if name in FLAGGED and _beats_unflagged(value, baseline[0]):
            return name
    return baseline[1]
