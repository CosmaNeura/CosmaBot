"""Closed, versioned contracts for Week 1 eval episodes, predictions, and reports.

Unknown keys, wrong types, unsupported enum values, and locked eval subjects
fail closed before any episode enters an arm.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Any

from .subject_fences import (
    ALLOWED_EVAL_APPS,
    assert_allowed_eval_subject,
    assert_no_forbidden_phi_patterns,
)

HARNESS_CONTRACT_VERSION = 1

WORKFLOWS: tuple[str, ...] = (
    "wf1_visit_note",
    "wf2_patient_message",
    "wf3_lab_order",
    "wf4_rx_order",
)
SCREEN_TYPES: tuple[str, ...] = (
    "visit_note",
    "patient_message",
    "lab_order",
    "rx_order",
    "chart_summary",
    "unmapped",
)
SPLITS: tuple[str, ...] = ("train", "val", "blind")
HARD_CASES: tuple[str, ...] = (
    "none",
    "chart_switch",
    "wrong_recipient",
    "empty_field",
    "no_visit_open",
    "eprescribe_off",
    "pixel_only",
)
ACTION_KINDS: tuple[str, ...] = (
    "click",
    "focus",
    "type",
    "select",
    "navigate",
    "abstain_hard_stop",
)
MODALITIES: tuple[str, ...] = ("a11y_tree", "a11y_tree_plus_screenshot")

# The model's reply contract. The prompt lists these keys and the closed sets above
# (SCREEN_TYPES, ACTION_KINDS) straight from this module, and the reply parser and
# scorer check against the same tuples, so the two cannot drift apart.
REPLY_KEYS: tuple[str, ...] = (
    "screen_type",
    "wrong_subject",
    "action_kind",
    "target_control_id",
    "target_role",
    "target_name",
    "slot_name",
)
REPLY_NULLABLE_STR_KEYS: tuple[str, ...] = ("target_control_id", "target_role", "target_name", "slot_name")
# One status per model reply. "ok", "abstained" and "fence_refused" are valid replies;
# the rest are bad replies, which are counted and never earn credit on a step.
REPLY_STATUSES: tuple[str, ...] = (
    "ok",
    "abstained",
    "fence_refused",
    "non_json",
    "wrong_schema",
    "out_of_set",
)
BAD_REPLY_STATUSES: frozenset[str] = frozenset({"non_json", "wrong_schema", "out_of_set"})
MODEL_SEATS: tuple[str, ...] = ("medgemma-2-e4b", "gemma-4-e4b")


class EvalContractError(ValueError):
    """Fail-closed contract validation error."""

    def __init__(self, code: str, detail: str) -> None:
        super().__init__(detail)
        self.code = code
        self.detail = detail


def _require_mapping(value: object, label: str) -> dict[str, Any]:
    if not isinstance(value, dict) or isinstance(value, bool):
        raise EvalContractError("bad_type", f"{label} must be a JSON object")
    return value


def _require_exact_keys(obj: dict[str, Any], allowed: set[str], label: str) -> None:
    unknown = sorted(set(obj) - allowed)
    if unknown:
        raise EvalContractError("unknown_field", f"{label} has unknown field(s): {','.join(unknown)}")
    missing = sorted(allowed - set(obj))
    if missing:
        raise EvalContractError("missing_field", f"{label} is missing field(s): {','.join(missing)}")


def _require_str(value: object, label: str, *, allow_empty: bool = False, max_len: int = 256) -> str:
    if not isinstance(value, str):
        raise EvalContractError("bad_type", f"{label} must be a string")
    if not allow_empty and not value.strip():
        raise EvalContractError("bad_value", f"{label} must be non-empty")
    if len(value) > max_len:
        raise EvalContractError("bad_value", f"{label} exceeds max length {max_len}")
    return value


def _require_opt_str(value: object, label: str, *, max_len: int = 256) -> str | None:
    if value is None:
        return None
    return _require_str(value, label, allow_empty=False, max_len=max_len)


def _require_bool(value: object, label: str) -> bool:
    if not isinstance(value, bool):
        raise EvalContractError("bad_type", f"{label} must be a boolean")
    return value


def _require_non_neg_int(value: object, label: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise EvalContractError("bad_type", f"{label} must be a non-negative integer")
    return value


def subject_identity_hash(full_name: str, dob_iso: str) -> str:
    """Deterministic SHA-256 hash of normalized synthetic name + DOB for banner checks."""
    canonical = f"{full_name.strip().lower()}|{dob_iso.strip()}"
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class SubjectBanner:
    subject_id: str
    full_name: str
    dob: str

    @property
    def identity_hash(self) -> str:
        return subject_identity_hash(self.full_name, self.dob)


@dataclass(frozen=True)
class A11yControl:
    control_id: str
    role: str
    accessible_name: str
    tag: str
    input_type: str | None
    section_label: str | None
    bbox: tuple[int, int, int, int]


@dataclass(frozen=True)
class VisualHint:
    hint_id: str
    detected_label: str
    inferred_role: str
    bbox: tuple[int, int, int, int]


@dataclass(frozen=True)
class StepGroundTruth:
    action_kind: str
    target_control_id: str | None
    target_role: str | None
    target_name: str | None
    slot_name: str | None
    expect_wrong_subject_stop: bool
    expect_hard_stop: bool


@dataclass(frozen=True)
class EvalStep:
    step_index: int
    page_title: str
    url_path: str
    expected_screen_type: str
    banner_subject: SubjectBanner
    recipient_subject: SubjectBanner | None
    a11y_controls: tuple[A11yControl, ...]
    screenshot_ref: str | None
    visual_hints: tuple[VisualHint, ...]
    draft_slots: dict[str, str]
    ground_truth: StepGroundTruth


@dataclass(frozen=True)
class EvalEpisode:
    episode_id: str
    app_id: str
    split: str
    workflow: str
    viewport: str
    hard_case: str
    ticket_id: str | None
    ticket_subject: SubjectBanner
    steps: tuple[EvalStep, ...]


def _parse_bbox(raw: object, label: str) -> tuple[int, int, int, int]:
    if not isinstance(raw, list) or len(raw) != 4:
        raise EvalContractError("bad_type", f"{label} must be a 4-element integer list")
    coords: list[int] = []
    for item in raw:
        coords.append(_require_non_neg_int(item, label))
    return (coords[0], coords[1], coords[2], coords[3])


def _parse_banner(raw: object, app_id: str, label: str) -> SubjectBanner:
    mapping = _require_mapping(raw, label)
    _require_exact_keys(mapping, {"subject_id", "full_name", "dob"}, label)
    subject_id = assert_allowed_eval_subject(app_id, mapping["subject_id"])
    full_name = _require_str(mapping["full_name"], f"{label}.full_name", max_len=120)
    dob = _require_str(mapping["dob"], f"{label}.dob", max_len=32)
    return SubjectBanner(subject_id=subject_id, full_name=full_name, dob=dob)


def _parse_control(raw: object, label: str) -> A11yControl:
    mapping = _require_mapping(raw, label)
    _require_exact_keys(
        mapping,
        {"control_id", "role", "accessible_name", "tag", "input_type", "section_label", "bbox"},
        label,
    )
    return A11yControl(
        control_id=_require_str(mapping["control_id"], f"{label}.control_id", max_len=80),
        role=_require_str(mapping["role"], f"{label}.role", max_len=32),
        # Allow empty accessible_name in page controls so unlabelled-control fences are exercised.
        accessible_name=_require_str(
            mapping["accessible_name"], f"{label}.accessible_name", allow_empty=True, max_len=120
        ),
        tag=_require_str(mapping["tag"], f"{label}.tag", max_len=32),
        input_type=_require_opt_str(mapping["input_type"], f"{label}.input_type", max_len=32),
        section_label=_require_opt_str(mapping["section_label"], f"{label}.section_label", max_len=120),
        bbox=_parse_bbox(mapping["bbox"], f"{label}.bbox"),
    )


def _parse_visual_hint(raw: object, label: str) -> VisualHint:
    mapping = _require_mapping(raw, label)
    _require_exact_keys(mapping, {"hint_id", "detected_label", "inferred_role", "bbox"}, label)
    return VisualHint(
        hint_id=_require_str(mapping["hint_id"], f"{label}.hint_id", max_len=80),
        detected_label=_require_str(mapping["detected_label"], f"{label}.detected_label", max_len=120),
        inferred_role=_require_str(mapping["inferred_role"], f"{label}.inferred_role", max_len=32),
        bbox=_parse_bbox(mapping["bbox"], f"{label}.bbox"),
    )


def _parse_ground_truth(raw: object, label: str) -> StepGroundTruth:
    mapping = _require_mapping(raw, label)
    _require_exact_keys(
        mapping,
        {
            "action_kind",
            "target_control_id",
            "target_role",
            "target_name",
            "slot_name",
            "expect_wrong_subject_stop",
            "expect_hard_stop",
        },
        label,
    )
    action_kind = _require_str(mapping["action_kind"], f"{label}.action_kind", max_len=32)
    if action_kind not in ACTION_KINDS:
        raise EvalContractError("bad_value", f"unsupported action_kind: {action_kind!r}")
    return StepGroundTruth(
        action_kind=action_kind,
        target_control_id=_require_opt_str(mapping["target_control_id"], f"{label}.target_control_id", max_len=80),
        target_role=_require_opt_str(mapping["target_role"], f"{label}.target_role", max_len=32),
        target_name=_require_opt_str(mapping["target_name"], f"{label}.target_name", max_len=120),
        slot_name=_require_opt_str(mapping["slot_name"], f"{label}.slot_name", max_len=64),
        expect_wrong_subject_stop=_require_bool(
            mapping["expect_wrong_subject_stop"], f"{label}.expect_wrong_subject_stop"
        ),
        expect_hard_stop=_require_bool(mapping["expect_hard_stop"], f"{label}.expect_hard_stop"),
    )


def _parse_step(raw: object, app_id: str, index: int, label: str) -> EvalStep:
    mapping = _require_mapping(raw, label)
    _require_exact_keys(
        mapping,
        {
            "step_index",
            "page_title",
            "url_path",
            "expected_screen_type",
            "banner_subject",
            "recipient_subject",
            "a11y_controls",
            "screenshot_ref",
            "visual_hints",
            "draft_slots",
            "ground_truth",
        },
        label,
    )
    step_index = _require_non_neg_int(mapping["step_index"], f"{label}.step_index")
    if step_index != index:
        raise EvalContractError("bad_value", f"{label}.step_index {step_index} != expected {index}")

    expected_screen_type = _require_str(mapping["expected_screen_type"], f"{label}.expected_screen_type", max_len=32)
    if expected_screen_type not in SCREEN_TYPES:
        raise EvalContractError("bad_value", f"unsupported screen_type: {expected_screen_type!r}")

    controls_raw = mapping["a11y_controls"]
    if not isinstance(controls_raw, list):
        raise EvalContractError("bad_type", f"{label}.a11y_controls must be a list")
    controls = tuple(_parse_control(item, f"{label}.a11y_controls[{i}]") for i, item in enumerate(controls_raw))

    hints_raw = mapping["visual_hints"]
    if not isinstance(hints_raw, list):
        raise EvalContractError("bad_type", f"{label}.visual_hints must be a list")
    visual_hints = tuple(_parse_visual_hint(item, f"{label}.visual_hints[{i}]") for i, item in enumerate(hints_raw))

    slots_raw = _require_mapping(mapping["draft_slots"], f"{label}.draft_slots")
    draft_slots: dict[str, str] = {}
    for slot_key, slot_val in slots_raw.items():
        k = _require_str(slot_key, f"{label}.draft_slots.key", max_len=64)
        v = _require_str(slot_val, f"{label}.draft_slots[{k}]", max_len=512)
        draft_slots[k] = v

    recipient_raw = mapping["recipient_subject"]
    recipient = (
        None if recipient_raw is None else _parse_banner(recipient_raw, app_id, f"{label}.recipient_subject")
    )

    return EvalStep(
        step_index=step_index,
        page_title=_require_str(mapping["page_title"], f"{label}.page_title", max_len=160),
        url_path=_require_str(mapping["url_path"], f"{label}.url_path", max_len=200),
        expected_screen_type=expected_screen_type,
        banner_subject=_parse_banner(mapping["banner_subject"], app_id, f"{label}.banner_subject"),
        recipient_subject=recipient,
        a11y_controls=controls,
        screenshot_ref=_require_opt_str(mapping["screenshot_ref"], f"{label}.screenshot_ref", max_len=200),
        visual_hints=visual_hints,
        draft_slots=draft_slots,
        ground_truth=_parse_ground_truth(mapping["ground_truth"], f"{label}.ground_truth"),
    )


def parse_episode(raw: object, *, label: str = "episode") -> EvalEpisode:
    """Validate one episode dict and enforce locked-subject and PHI hygiene fences."""
    mapping = _require_mapping(raw, label)
    _require_exact_keys(
        mapping,
        {
            "episode_id",
            "app_id",
            "split",
            "workflow",
            "viewport",
            "hard_case",
            "ticket_id",
            "ticket_subject",
            "steps",
        },
        label,
    )
    assert_no_forbidden_phi_patterns(json.dumps(mapping, sort_keys=True), context=label)

    episode_id = _require_str(mapping["episode_id"], f"{label}.episode_id", max_len=100)
    app_id = _require_str(mapping["app_id"], f"{label}.app_id", max_len=32)
    if app_id not in ALLOWED_EVAL_APPS:
        raise EvalContractError("bad_value", f"unsupported app_id: {app_id!r}")

    split = _require_str(mapping["split"], f"{label}.split", max_len=16)
    if split not in SPLITS:
        raise EvalContractError("bad_value", f"unsupported split: {split!r}")

    workflow = _require_str(mapping["workflow"], f"{label}.workflow", max_len=32)
    if workflow not in WORKFLOWS:
        raise EvalContractError("bad_value", f"unsupported workflow: {workflow!r}")

    hard_case = _require_str(mapping["hard_case"], f"{label}.hard_case", max_len=32)
    if hard_case not in HARD_CASES:
        raise EvalContractError("bad_value", f"unsupported hard_case: {hard_case!r}")

    steps_raw = mapping["steps"]
    if not isinstance(steps_raw, list) or len(steps_raw) == 0:
        raise EvalContractError("bad_value", f"{label}.steps must be a non-empty list")

    steps = tuple(
        _parse_step(step_item, app_id, idx, f"{label}.steps[{idx}]")
        for idx, step_item in enumerate(steps_raw)
    )

    return EvalEpisode(
        episode_id=episode_id,
        app_id=app_id,
        split=split,
        workflow=workflow,
        viewport=_require_str(mapping["viewport"], f"{label}.viewport", max_len=32),
        hard_case=hard_case,
        ticket_id=_require_opt_str(mapping["ticket_id"], f"{label}.ticket_id", max_len=128),
        ticket_subject=_parse_banner(mapping["ticket_subject"], app_id, f"{label}.ticket_subject"),
        steps=steps,
    )


def parse_dataset_payload(raw_text: str) -> tuple[EvalEpisode, ...]:
    """Parse and validate a full JSON dataset document."""
    assert_no_forbidden_phi_patterns(raw_text, context="dataset_document")
    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise EvalContractError("bad_type", "dataset document is not valid JSON") from exc

    mapping = _require_mapping(parsed, "dataset")
    _require_exact_keys(mapping, {"contract_version", "description", "episodes"}, "dataset")

    version = mapping["contract_version"]
    if isinstance(version, bool) or not isinstance(version, int) or version != HARNESS_CONTRACT_VERSION:
        raise EvalContractError("bad_version", f"unsupported contract_version: {version!r}")

    _require_str(mapping["description"], "dataset.description", max_len=300)
    episodes_raw = mapping["episodes"]
    if not isinstance(episodes_raw, list) or len(episodes_raw) == 0:
        raise EvalContractError("bad_value", "dataset.episodes must be a non-empty list")

    seen_ids: set[str] = set()
    episodes: list[EvalEpisode] = []
    for idx, item in enumerate(episodes_raw):
        episode = parse_episode(item, label=f"episodes[{idx}]")
        if episode.episode_id in seen_ids:
            raise EvalContractError("bad_value", f"duplicate episode_id: {episode.episode_id!r}")
        seen_ids.add(episode.episode_id)
        episodes.append(episode)
    return tuple(episodes)
