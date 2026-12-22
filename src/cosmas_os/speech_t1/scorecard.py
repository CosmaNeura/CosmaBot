"""Proposed T1 gates. Rates are fractions and memory is decimal GB."""

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from math import isclose, isfinite
from typing import Literal

Status = Literal["pass", "fail", "missing", "reported"]


@dataclass(frozen=True)
class Row:
    status: Status
    values: Mapping[str, float | None]
    proposed: bool = True


def _measure(
    values: Mapping[str, float], keys: tuple[str, ...], passes: Callable[..., bool] | None
) -> Row:
    evidence = {key: values.get(key) for key in keys}
    present = []
    for value in evidence.values():
        if value is not None:
            if isinstance(value, bool) or not isfinite(value) or value < 0:
                raise ValueError("Measurements must be finite nonnegative numbers")
            present.append(value)
    if len(present) < len(keys):
        return Row("missing", evidence)
    if passes is None:
        return Row("reported", evidence)
    return Row("pass" if passes(*present) else "fail", evidence)


def score_phone(values: Mapping[str, float]) -> tuple[Status, dict[int, Row]]:
    """Score one phone arm on a common corpus against the measured cloud baseline."""
    rows = {
        1: _measure(values, ("first_text_s", "cloud_first_text_s"), lambda p, c: p <= 2 and p <= c),
        2: _measure(values, ("note_ready_s_12min", "cloud_note_ready_s_12min"),
                    lambda p, c: p <= 30 and p < c),
        3: _measure(values, ("primock55_wer", "synthetic_wer", "cloud_synthetic_wer"),
                    lambda p, s, c: p <= 0.125 and s <= c + 0.02),
        4: _measure(values, ("raw_drug_error", "checked_drug_error"),
                    lambda r, c: r <= 0.16 and c <= 0.12),
        5: _measure(values, ("two_speaker_accuracy", "three_speaker_accuracy"),
                    lambda a, b: 0.95 <= a <= 1 and 0.90 <= b <= 1),
        6: _measure(values, ("whole_visit_swaps",), lambda n: n == 0),
        7: _measure(values, ("wrong_segments_flagged", "two_speaker_flag_rate", "family_other_rate"),
                    lambda w, f, o: 0.80 <= w <= 1 and f <= 0.10 and 0.80 <= o <= 1),
        8: _measure(values, ("phone_peak_gb", "app_kills_30min", "locked_continues", "battery_percent_30min"),
                    lambda m, k, locked, b: m <= 1.5 and k == 0 and locked in (0, 1) and b <= 100),
        9: _measure(values, ("m5_peak_gb", "m5_swap_growth_gb"), lambda m, s: m <= 3 and s == 0),
        10: _measure(values, ("audio_egress_bytes",), lambda n: n == 0),
        # The race and pairing rows are filled separately from their respective receipts.
        11: Row("missing", {}),
        12: Row("missing", {}),
    }
    required = [rows[i].status for i in (1, 2, 3, 4, 5, 6, 8, 10)]
    status = "fail" if "fail" in required else "missing" if "missing" in required else "pass"
    return status, rows


def score_pairing(values: Mapping[str, float], *, unchanged_words: bool = False) -> Row:
    row = _measure(
        values,
        ("base_wer", "arm_wer", "base_term_error", "arm_term_error", "der", "der_collar_s",
         "word_attribution_error", "role_error", "arrival_order_role_error"),
        lambda base_w, arm_w, base_t, arm_t, *_: (
            base_t > 0
            and (arm_t <= base_t * 2 / 3 or isclose(arm_t, base_t * 2 / 3, rel_tol=1e-12))
            and (arm_w <= base_w + 0.005 or isclose(arm_w, base_w + 0.005, rel_tol=1e-12))
        ),
    )

    if unchanged_words and row.status != "missing":
        same_errors = (
            row.values["base_wer"] == row.values["arm_wer"]
            and row.values["base_term_error"] == row.values["arm_term_error"]
        )
        return Row("reported" if same_errors else "fail", row.values)
    return row


EditCounts = Callable[[list[str], list[str]], tuple[int, int, int]]


def corpus_error(
    pairs: Sequence[tuple[str, str]],
    tokenize: Callable[[str], list[str]],
    edit_counts: EditCounts,
) -> float | None:
    """Use the injected Week 1 scorer for words or a locked-term token stream."""
    edits = words = 0
    for reference, hypothesis in pairs:
        ref, hyp = tokenize(reference), tokenize(hypothesis)
        edits += sum(edit_counts(ref, hyp))
        words += len(ref)
    return edits / words if words else None
