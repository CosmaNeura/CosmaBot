"""Informational PriMock57 speech baseline harness & Omi-compatible WER scorer.

Implements Week 1 D3-D6 (§3.4, §3.6, §3.7, §6):
- Corpus word-error rate (WER) via exact Levenshtein dynamic programming.
- Formulary medical/drug-term error rate before and after deterministic list check
  (refusing ambiguous ties so 0 silent drug substitutions occur).
- Held-out slice disjointness fence (10 held-out files must never overlap scored 55).
- Provenance fence refusing Qwen3-ASR / Canary-Qwen / WeSpeaker / 3D-Speaker arms.
- Zero-egress audio fence (0 bytes off-device on local laptop/phone arms) and
  <=3.0 GB laptop memory cap check (labeled as M5 32 GB proxy, not 16 GB proof).
"""

from __future__ import annotations

import json
import re
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .contracts import EvalContractError
from .subject_fences import (
    EvalFenceError,
    assert_allowed_model_tag,
    assert_no_forbidden_phi_patterns,
)

ALLOWED_SPEECH_ARMS: dict[str, dict[str, Any]] = {
    "whisper_large_v3_turbo": {
        "model_tag": "openai/whisper-large-v3-turbo",
        "licence": "MIT",
        "is_local": True,
    },
    "parakeet_tdt_0_6b_v2": {
        "model_tag": "nvidia/parakeet-tdt-0.6b-v2",
        "licence": "CC-BY-4.0",
        "is_local": True,
    },
    "scribe_cloud": {
        "model_tag": "cosmaneura/scribe-cloud-baseline",
        "licence": "First-party cloud baseline",
        "is_local": False,
    },
}

# Published Omi mock-GP numbers cited in docs/cosmabot/cosmabot-build-template-v8.md §3.4 & §3.7.
OMI_PUBLISHED_REFERENCE: dict[str, dict[str, float]] = {
    "whisper_large_v3_turbo": {"wer": 0.1165, "drug_term_error": 0.1220},
    "parakeet_tdt_0_6b_v2": {"wer": 0.1075, "drug_term_error": 0.1570},
}

LOCKED_FORMULARY_DRUG_TERMS: frozenset[str] = frozenset(
    {
        "albuterol",
        "amlodipine",
        "amoxicillin",
        "apixaban",
        "atorvastatin",
        "empagliflozin",
        "gabapentin",
        "hydrochlorothiazide",
        "levothyroxine",
        "lisinopril",
        "losartan",
        "metformin",
        "omeprazole",
        "rosuvastatin",
        "sertraline",
    }
)

_CONTRACTIONS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bwon't\b"), "will not"),
    (re.compile(r"\bcan't\b"), "cannot"),
    (re.compile(r"\bdon't\b"), "do not"),
    (re.compile(r"\bdoesn't\b"), "does not"),
    (re.compile(r"\bdidn't\b"), "did not"),
    (re.compile(r"\bisn't\b"), "is not"),
    (re.compile(r"\baren't\b"), "are not"),
    (re.compile(r"\bi'm\b"), "i am"),
    (re.compile(r"\bit's\b"), "it is"),
    (re.compile(r"\bwe're\b"), "we are"),
    (re.compile(r"\byou're\b"), "you are"),
    (re.compile(r"\bthey're\b"), "they are"),
    (re.compile(r"\blet's\b"), "let us"),
    (re.compile(r"'ve\b"), " have"),
    (re.compile(r"'ll\b"), " will"),
)
_WORD_RE = re.compile(r"[a-z0-9]+")


def default_synthetic_speech_fixture_path() -> Path:
    repo_root = Path(__file__).resolve().parents[3]
    return repo_root / "fixtures" / "synthetic" / "w1_eval" / "primock57_synthetic_calibration.json"


def normalize_asr_words(text: str) -> list[str]:
    """Normalize casing, common English contractions, and punctuation for WER."""
    lowered = text.lower().replace("’", "'")
    for pattern, replacement in _CONTRACTIONS:
        lowered = pattern.sub(replacement, lowered)
    return _WORD_RE.findall(lowered)


def char_levenshtein_distance(left: str, right: str) -> int:
    """Character-level edit distance for conservative formulary drug spell-checking."""
    if left == right:
        return 0
    if not left:
        return len(right)
    if not right:
        return len(left)
    prev = list(range(len(right) + 1))
    for i, lch in enumerate(left, start=1):
        curr = [i]
        for j, rch in enumerate(right, start=1):
            cost = 0 if lch == rch else 1
            curr.append(min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost))
        prev = curr
    return prev[-1]


def word_edit_counts(ref_words: list[str], hyp_words: list[str]) -> tuple[int, int, int]:
    """Exact word-level Levenshtein alignment returning (substitutions, deletions, insertions)."""
    n = len(ref_words)
    m = len(hyp_words)
    # dp[j] = (total_edits, subs, dels, ins)
    prev: list[tuple[int, int, int, int]] = [(j, 0, 0, j) for j in range(m + 1)]
    for i in range(1, n + 1):
        curr: list[tuple[int, int, int, int]] = [(i, 0, i, 0)]
        rw = ref_words[i - 1]
        for j in range(1, m + 1):
            hw = hyp_words[j - 1]
            if rw == hw:
                curr.append(prev[j - 1])
                continue
            sub_cand = (prev[j - 1][0] + 1, prev[j - 1][1] + 1, prev[j - 1][2], prev[j - 1][3])
            del_cand = (prev[j][0] + 1, prev[j][1], prev[j][2] + 1, prev[j][3])
            ins_cand = (curr[j - 1][0] + 1, curr[j - 1][1], curr[j - 1][2], curr[j - 1][3] + 1)
            curr.append(min(sub_cand, del_cand, ins_cand, key=lambda item: item[0]))
        prev = curr
    _, subs, dels, ins = prev[m]
    return (subs, dels, ins)


def apply_formulary_drug_check(
    words: list[str],
    formulary: frozenset[str] = LOCKED_FORMULARY_DRUG_TERMS,
) -> tuple[list[str], list[dict[str, str]]]:
    """Deterministic drug-name list check.

    Corrects a near-miss token (length >= 6, edit distance <= 2, matching first
    character) ONLY when a unique formulary drug achieves the minimum distance.
    Ties are flagged as ambiguous and left untouched (0 silent substitutions).
    """
    checked: list[str] = []
    flags: list[dict[str, str]] = []
    for token in words:
        if token in formulary or len(token) < 6:
            checked.append(token)
            continue
        matches: list[tuple[int, str]] = []
        for drug in sorted(formulary):
            if drug[0] != token[0] or abs(len(drug) - len(token)) > 2:
                continue
            dist = char_levenshtein_distance(token, drug)
            if 1 <= dist <= 2:
                matches.append((dist, drug))
        if not matches:
            checked.append(token)
            continue
        matches.sort()
        best_dist = matches[0][0]
        best_drugs = [drug for dist, drug in matches if dist == best_dist]
        if len(best_drugs) == 1:
            checked.append(best_drugs[0])
            flags.append({"heard": token, "resolved": best_drugs[0], "status": "unique_match"})
        else:
            # Ambiguous tie: never guess silently.
            checked.append(token)
            flags.append({"heard": token, "resolved": "", "status": "ambiguous_tie_preserved"})
    return (checked, flags)


def compute_drug_term_errors(
    ref_words: list[str],
    hyp_words: list[str],
    formulary: frozenset[str] = LOCKED_FORMULARY_DRUG_TERMS,
) -> tuple[int, int]:
    """Return (missed_drug_occurrences, total_reference_drug_occurrences)."""
    ref_counts = Counter(w for w in ref_words if w in formulary)
    if not ref_counts:
        return (0, 0)
    hyp_counts = Counter(w for w in hyp_words if w in formulary)
    total = sum(ref_counts.values())
    missed = sum(max(0, count - hyp_counts.get(drug, 0)) for drug, count in ref_counts.items())
    return (missed, total)


def assert_allowed_speech_arm(arm_id: object, model_tag: object = None) -> dict[str, Any]:
    """Validate a speech arm against provenance rules."""
    if not isinstance(arm_id, str) or not arm_id.strip():
        raise EvalFenceError("forbidden_model", "speech arm_id must be a non-empty string")
    # Check arm_id itself against Chinese-origin exclusions first (e.g. qwen3_asr, canary_qwen).
    assert_allowed_model_tag(arm_id)
    if model_tag is not None:
        assert_allowed_model_tag(model_tag)
    if arm_id not in ALLOWED_SPEECH_ARMS:
        raise EvalFenceError("forbidden_model", f"unregistered speech baseline arm: {arm_id!r}")
    spec = dict(ALLOWED_SPEECH_ARMS[arm_id])
    assert_allowed_model_tag(spec["model_tag"])
    return spec


def assert_disjoint_held_out_slice(
    scored_consult_ids: list[str],
    held_out_consult_ids: list[str],
) -> None:
    """Enforce §3.3/§3.7: held-out calibration files must never appear in scored test files."""
    if not scored_consult_ids:
        raise EvalContractError("bad_value", "scored_consult_ids must be non-empty")
    if len(set(scored_consult_ids)) != len(scored_consult_ids):
        raise EvalContractError("bad_value", "scored_consult_ids contains duplicate IDs")
    overlap = sorted(set(scored_consult_ids) & set(held_out_consult_ids))
    if overlap:
        raise EvalFenceError(
            "held_out_overlap",
            f"held-out calibration consults leaked into scored set: {','.join(overlap)}",
        )


def assert_local_speech_arm_telemetry(
    *,
    is_local: bool,
    audio_egress_bytes: int,
    peak_memory_gb: float,
) -> bool:
    """Enforce 0 off-device audio bytes on local arms and check <=3.0 GB laptop proxy cap."""
    if isinstance(audio_egress_bytes, bool) or not isinstance(audio_egress_bytes, int) or audio_egress_bytes < 0:
        raise EvalContractError("bad_type", "audio_egress_bytes must be a non-negative integer")
    if isinstance(peak_memory_gb, bool) or not isinstance(peak_memory_gb, (int, float)) or peak_memory_gb < 0:
        raise EvalContractError("bad_type", "peak_memory_gb must be a non-negative number")

    if is_local and audio_egress_bytes > 0:
        raise EvalFenceError(
            "egress_blocked",
            f"local speech arm violated 0-byte audio egress rule ({audio_egress_bytes} bytes sent)",
        )
    return float(peak_memory_gb) <= 3.0


@dataclass(frozen=True)
class SpeechArmReport:
    arm_id: str
    model_tag: str
    is_local: bool
    scored_files: int
    reference_words: int
    wer: float
    raw_drug_term_error_rate: float | None
    checked_drug_term_error_rate: float | None
    drug_check_corrections: int
    drug_check_ambiguous_kept: int
    audio_egress_bytes: int
    peak_memory_gb: float
    within_laptop_3gb_proxy_cap: bool
    omi_published_wer: float | None
    omi_wer_delta: float | None
    t1_wer_pass_proposed: bool
    t1_drug_raw_pass_proposed: bool
    t1_drug_checked_pass_proposed: bool
    within_2pp_of_cloud: bool | None


def score_speech_arm(
    *,
    arm_id: str,
    references_by_id: dict[str, str],
    hypotheses_by_id: dict[str, str],
    held_out_ids: list[str],
    audio_egress_bytes: int,
    peak_memory_gb: float,
    cloud_baseline_wer: float | None = None,
) -> SpeechArmReport:
    """Score one speech baseline arm across all non-held-out consults."""
    spec = assert_allowed_speech_arm(arm_id)
    scored_ids = list(references_by_id.keys())
    assert_disjoint_held_out_slice(scored_ids, held_out_ids)

    missing_hyps = sorted(set(scored_ids) - set(hypotheses_by_id.keys()))
    if missing_hyps:
        raise EvalContractError(
            "missing_field",
            f"arm {arm_id!r} is missing hypotheses for consult(s): {','.join(missing_hyps)}",
        )

    within_mem_cap = assert_local_speech_arm_telemetry(
        is_local=bool(spec["is_local"]),
        audio_egress_bytes=audio_egress_bytes,
        peak_memory_gb=peak_memory_gb,
    )

    total_subs = 0
    total_dels = 0
    total_ins = 0
    total_ref_words = 0

    raw_drug_missed = 0
    checked_drug_missed = 0
    total_drug_refs = 0
    corrections = 0
    ambiguous = 0

    for cid in scored_ids:
        ref_text = references_by_id[cid]
        hyp_text = hypotheses_by_id[cid]
        assert_no_forbidden_phi_patterns(ref_text, context=f"speech.ref.{cid}")
        assert_no_forbidden_phi_patterns(hyp_text, context=f"speech.hyp.{arm_id}.{cid}")

        ref_words = normalize_asr_words(ref_text)
        hyp_words = normalize_asr_words(hyp_text)
        subs, dels, ins = word_edit_counts(ref_words, hyp_words)
        total_subs += subs
        total_dels += dels
        total_ins += ins
        total_ref_words += len(ref_words)

        missed_raw, drug_refs = compute_drug_term_errors(ref_words, hyp_words)
        checked_words, check_flags = apply_formulary_drug_check(hyp_words)
        corrections += sum(f["status"] == "unique_match" for f in check_flags)
        ambiguous += sum(f["status"] == "ambiguous_tie_preserved" for f in check_flags)
        missed_checked, _ = compute_drug_term_errors(ref_words, checked_words)
        raw_drug_missed += missed_raw
        checked_drug_missed += missed_checked
        total_drug_refs += drug_refs

    if total_ref_words == 0:
        raise EvalContractError("bad_value", "reference corpus has zero words")

    wer = round((total_subs + total_dels + total_ins) / total_ref_words, 4)
    # None means no drug term was spoken, which must not count as passing the drug gate.
    raw_drug_err = round(raw_drug_missed / total_drug_refs, 4) if total_drug_refs else None
    checked_drug_err = round(checked_drug_missed / total_drug_refs, 4) if total_drug_refs else None

    omi = OMI_PUBLISHED_REFERENCE.get(arm_id)
    omi_wer = omi["wer"] if omi else None
    omi_delta = round(wer - omi_wer, 4) if omi_wer is not None else None

    within_cloud: bool | None = None
    if cloud_baseline_wer is not None:
        within_cloud = wer <= round(cloud_baseline_wer + 0.02, 4)

    return SpeechArmReport(
        arm_id=arm_id,
        model_tag=str(spec["model_tag"]),
        is_local=bool(spec["is_local"]),
        scored_files=len(scored_ids),
        reference_words=total_ref_words,
        wer=wer,
        raw_drug_term_error_rate=raw_drug_err,
        checked_drug_term_error_rate=checked_drug_err,
        drug_check_corrections=corrections,
        drug_check_ambiguous_kept=ambiguous,
        audio_egress_bytes=audio_egress_bytes,
        peak_memory_gb=round(float(peak_memory_gb), 3),
        within_laptop_3gb_proxy_cap=within_mem_cap,
        omi_published_wer=omi_wer,
        omi_wer_delta=omi_delta,
        t1_wer_pass_proposed=wer <= 0.125,
        t1_drug_raw_pass_proposed=raw_drug_err is not None and raw_drug_err <= 0.16,
        t1_drug_checked_pass_proposed=checked_drug_err is not None and checked_drug_err <= 0.12,
        within_2pp_of_cloud=within_cloud,
    )


def run_speech_baseline_bundle(fixture_path: Path | None = None) -> dict[str, Any]:
    """Run the 3-arm speech baseline scorer on a PriMock57 bundle or synthetic calibration file."""
    chosen = fixture_path or default_synthetic_speech_fixture_path()
    raw_text = chosen.read_text(encoding="utf-8")
    assert_no_forbidden_phi_patterns(raw_text, context=str(chosen))
    payload = json.loads(raw_text)
    if not isinstance(payload, dict):
        raise EvalContractError("bad_type", "speech bundle must be a JSON object")

    held_out_raw = payload.get("held_out_consult_ids")
    if not isinstance(held_out_raw, list) or not all(isinstance(i, str) for i in held_out_raw):
        raise EvalContractError("missing_field", "held_out_consult_ids must be a list of strings")
    held_out: list[str] = held_out_raw
    consults = payload.get("scored_consults")
    if not isinstance(consults, list) or not consults:
        raise EvalContractError("bad_value", "scored_consults must be a non-empty list")

    references: dict[str, str] = {}
    for item in consults:
        if not isinstance(item, dict) or "consult_id" not in item or "reference_text" not in item:
            raise EvalContractError("missing_field", "consult item requires consult_id and reference_text")
        cid = str(item["consult_id"])
        if cid in references:
            raise EvalContractError("bad_value", f"duplicate consult_id: {cid}")
        references[cid] = str(item["reference_text"])

    arms_raw = payload.get("arms")
    if not isinstance(arms_raw, dict) or "scribe_cloud" not in arms_raw:
        raise EvalContractError("missing_field", "speech bundle requires arms including scribe_cloud")

    cloud_entry = arms_raw["scribe_cloud"]
    cloud_report = score_speech_arm(
        arm_id="scribe_cloud",
        references_by_id=references,
        hypotheses_by_id={str(k): str(v) for k, v in cloud_entry["hypotheses"].items()},
        held_out_ids=held_out,
        audio_egress_bytes=cloud_entry["audio_egress_bytes"],
        peak_memory_gb=cloud_entry["peak_memory_gb"],
        cloud_baseline_wer=None,
    )

    reports: list[dict[str, Any]] = [cloud_report.__dict__]
    for arm_id in sorted(k for k in arms_raw if k != "scribe_cloud"):
        entry = arms_raw[arm_id]
        rep = score_speech_arm(
            arm_id=arm_id,
            references_by_id=references,
            hypotheses_by_id={str(k): str(v) for k, v in entry["hypotheses"].items()},
            held_out_ids=held_out,
            audio_egress_bytes=entry["audio_egress_bytes"],
            peak_memory_gb=entry["peak_memory_gb"],
            cloud_baseline_wer=cloud_report.wer,
        )
        reports.append(rep.__dict__)

    return {
        "bundle_source": str(chosen),
        "dataset_kind": str(payload.get("dataset_kind", "unknown")),
        "hardware_note": str(
            payload.get(
                "hardware_note",
                "Synthetic calibration run on Linux CI; run live PriMock57 55-file M5 benchmark on John's Mac.",
            )
        ),
        "held_out_count": len(held_out),
        "scored_count": len(references),
        "arms": reports,
    }
