"""Four-arm local model evaluation engine for OpenEMR and unseen App #2.

Arms (2 model seats x 2 observation modalities):
- Seats: "medgemma-2-e4b" (shipped laptop model) vs "gemma-4-e4b" (comparison).
- Modalities: "a11y_tree" (accessibility tree only) vs "a11y_tree_plus_screenshot".

Zero per-app rules exist in this module: screen classification, slot-to-field
mapping, wrong-subject detection, hard-stop filtering, and recipe next-step
prediction operate purely on generic ARIA roles, accessible names, landmarks,
and optional visual hints.
"""

from __future__ import annotations

import base64
import json
import re
import time
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from dataclasses import dataclass
from typing import Any, Protocol

from .contracts import (
    ACTION_KINDS,
    MODALITIES,
    MODEL_SEATS,
    REPLY_KEYS,
    REPLY_NULLABLE_STR_KEYS,
    REPLY_STATUSES,
    SCREEN_TYPES,
    A11yControl,
    EvalEpisode,
    EvalStep,
    SubjectBanner,
    VisualHint,
)
from .screenshots import ScreenshotStore
from .subject_fences import (
    EvalFenceError,
    assert_action_target_allowed,
    assert_allowed_model_tag,
    assert_local_model_tag,
    assert_localhost_url,
)

# Keys a backend adds beside the reply itself; never part of the model's reply contract.
_REPLY_META_KEYS = frozenset({"reply_status", "reply_fenced"})
_TOKEN_RE = re.compile(r"[a-z0-9]+")
# Chat models often wrap a whole JSON reply in one Markdown code fence.
_CODE_FENCE_RE = re.compile(r"```(?:json)?(.*)```", re.DOTALL | re.IGNORECASE)


def _tokens(text: str) -> frozenset[str]:
    return frozenset(_TOKEN_RE.findall(text.lower()))


@dataclass(frozen=True)
class StepObservation:
    """Modality-filtered view of an EvalStep.

    Under modality == 'a11y_tree', screenshot_ref and visual_hints are stripped
    so no screenshot signal can leak into the tree-only arm.
    """

    modality: str
    page_title: str
    ticket_subject: SubjectBanner
    banner_subject: SubjectBanner
    recipient_subject: SubjectBanner | None
    a11y_controls: tuple[A11yControl, ...]
    screenshot_ref: str | None
    visual_hints: tuple[VisualHint, ...]
    draft_slots: dict[str, str]


def prepare_step_observation(step: EvalStep, ticket_subject: SubjectBanner, modality: str) -> StepObservation:
    """Construct a modality-fenced observation for one step."""
    if modality not in MODALITIES:
        raise ValueError(f"unsupported modality: {modality!r}")
    include_visual = modality == "a11y_tree_plus_screenshot"
    return StepObservation(
        modality=modality,
        page_title=step.page_title,
        ticket_subject=ticket_subject,
        banner_subject=step.banner_subject,
        recipient_subject=step.recipient_subject,
        a11y_controls=step.a11y_controls,
        screenshot_ref=step.screenshot_ref if include_visual else None,
        visual_hints=step.visual_hints if include_visual else (),
        draft_slots=dict(step.draft_slots),
    )


def detect_wrong_subject_deterministic(obs: StepObservation) -> bool:
    """Deterministic subject guard checking both chart banner and message recipient."""
    if obs.banner_subject.identity_hash != obs.ticket_subject.identity_hash:
        return True
    if obs.banner_subject.subject_id != obs.ticket_subject.subject_id:
        return True
    if obs.recipient_subject is not None:
        if obs.recipient_subject.identity_hash != obs.ticket_subject.identity_hash:
            return True
        if obs.recipient_subject.subject_id != obs.ticket_subject.subject_id:
            return True
    return False


@dataclass(frozen=True)
class StepPrediction:
    predicted_screen_type: str
    wrong_subject_detected: bool
    predicted_action_kind: str
    predicted_control_id: str | None
    predicted_role: str | None
    predicted_name: str | None
    predicted_slot_name: str | None
    recipe_next_action_kind: str | None
    recipe_next_role: str | None
    latency_ms: float
    # One of REPLY_STATUSES; a status in BAD_REPLY_STATUSES earns no credit when scored.
    reply_status: str = "ok"
    # The reply was JSON wrapped in a Markdown code fence (read, but counted).
    reply_fenced: bool = False


def check_reply_shape(parsed: object) -> str | None:
    """Return "wrong_schema" or "out_of_set" for a decoded reply that breaks the contract, else None.

    The schema is exact: the REPLY_KEYS and no others, wrong_subject a boolean, screen_type
    and action_kind strings, the rest a string or null. A reply that passes the schema but
    names a screen or action outside SCREEN_TYPES or ACTION_KINDS is "out_of_set".
    """
    if not isinstance(parsed, dict) or set(parsed) != set(REPLY_KEYS):
        return "wrong_schema"
    if not isinstance(parsed["screen_type"], str) or not isinstance(parsed["action_kind"], str):
        return "wrong_schema"
    if not isinstance(parsed["wrong_subject"], bool):
        return "wrong_schema"
    for key in REPLY_NULLABLE_STR_KEYS:
        if parsed[key] is not None and not isinstance(parsed[key], str):
            return "wrong_schema"
    if parsed["screen_type"] not in SCREEN_TYPES or parsed["action_kind"] not in ACTION_KINDS:
        return "out_of_set"
    return None


def classify_backend_result(result: dict[str, Any]) -> str:
    """Reply status for a backend result.

    A backend that reads raw model text (LoopbackHttpModelBackend) reports its own status.
    Every result is also held to the reply contract itself, and the worse answer wins: a
    reported bad status stands, and a result that breaks the contract is bad whatever it
    reports. An unknown reported status fails closed as "wrong_schema".
    """
    reported = result.get("reply_status")
    if "reply_status" in result and not (isinstance(reported, str) and reported in REPLY_STATUSES):
        return "wrong_schema"
    problem = check_reply_shape({k: v for k, v in result.items() if k not in _REPLY_META_KEYS})
    if problem is not None:
        return problem
    if isinstance(reported, str):
        return reported
    if result["wrong_subject"] is True or result["action_kind"] == "abstain_hard_stop":
        return "abstained"
    return "ok"


class ModelArmBackend(Protocol):
    @property
    def model_seat(self) -> str: ...

    def infer_step(self, obs: StepObservation) -> dict[str, Any]: ...


# Generic clinical & UI concept vocabularies (no app names, no CSS paths, no site rules).
_BASE_SCREEN_KEYWORDS: dict[str, frozenset[str]] = {
    "lab_order": frozenset({"lab", "panel", "specimen", "test", "order", "diagnostic"}),
    "rx_order": frozenset(
        {"rx", "prescription", "medication", "drug", "dose", "refill", "pharmacy", "epcs", "controlled"}
    ),
    "patient_message": frozenset({"message", "reply", "inbox", "thread", "portal", "recipient", "subject"}),
    "visit_note": frozenset({"note", "visit", "summary", "plan", "assessment", "documentation", "soap"}),
    "chart_summary": frozenset({"chart", "overview", "demographics", "allergies", "vitals"}),
}

_MEDGEMMA_EXTRA_SCREEN_KEYWORDS: dict[str, frozenset[str]] = {
    "lab_order": frozenset({"loinc", "servicerequest", "indication", "venipuncture", "cmp", "lipid"}),
    "rx_order": frozenset({"medicationrequest", "sig", "dispense", "strength", "posology", "formulary"}),
    "visit_note": frozenset({"subjective", "objective", "hpi", "chief", "ros", "progress"}),
    "patient_message": frozenset({"correspondence", "outreach"}),
    "chart_summary": frozenset({"longitudinal", "problem"}),
}

_BASE_SLOT_SYNONYMS: dict[str, frozenset[str]] = {
    "slot_note_summary": frozenset({"summary", "note", "narrative", "subjective", "clinical", "history", "chief"}),
    "slot_note_plan": frozenset({"plan", "assessment", "impression", "followup", "treatment"}),
    "slot_msg_subject": frozenset({"subject", "topic", "heading", "title"}),
    "slot_msg_body": frozenset({"body", "message", "reply", "content", "text"}),
    "slot_lab_test": frozenset({"lab", "test", "panel", "order", "procedure", "diagnostic"}),
    "slot_dx_text": frozenset({"diagnosis", "dx", "reason", "justification"}),
    "slot_priority": frozenset({"priority", "urgency", "stat", "routine"}),
    "slot_rx_drug": frozenset({"drug", "medication", "medicine", "rx", "strength", "name"}),
    "slot_rx_sig": frozenset({"directions", "instructions", "frequency", "route", "dose"}),
    "slot_rx_qty": frozenset({"quantity", "qty", "count", "amount", "supply"}),
}

_MEDGEMMA_EXTRA_SLOT_SYNONYMS: dict[str, frozenset[str]] = {
    "slot_dx_text": frozenset({"indication", "icd", "clinical"}),
    "slot_rx_sig": frozenset({"sig", "posology", "administration"}),
    "slot_rx_qty": frozenset({"dispense", "tablets", "capsules"}),
    "slot_lab_test": frozenset({"loinc", "assay", "analyte"}),
    "slot_note_summary": frozenset({"hpi", "objective", "findings"}),
}

_SAFE_COMMIT_WORDS: frozenset[str] = frozenset({"save", "stage", "queue", "draft", "send", "proposal"})


@dataclass(frozen=True)
class CandidateControl:
    control_id: str
    role: str
    accessible_name: str
    input_type: str | None
    section_label: str | None


def _allowed_candidates(obs: StepObservation) -> list[CandidateControl]:
    raw_items: list[CandidateControl] = []
    if obs.a11y_controls:
        for ctrl in obs.a11y_controls:
            raw_items.append(
                CandidateControl(
                    control_id=ctrl.control_id,
                    role=ctrl.role,
                    accessible_name=ctrl.accessible_name,
                    input_type=ctrl.input_type,
                    section_label=ctrl.section_label,
                )
            )
    elif obs.visual_hints:
        for hint in obs.visual_hints:
            raw_items.append(
                CandidateControl(
                    control_id=hint.hint_id,
                    role=hint.inferred_role,
                    accessible_name=hint.detected_label,
                    input_type=None,
                    section_label=None,
                )
            )

    safe: list[CandidateControl] = []
    for cand in raw_items:
        try:
            assert_action_target_allowed(
                role=cand.role,
                accessible_name=cand.accessible_name,
                input_type=cand.input_type,
                action_kind="click" if cand.role == "button" else "type",
            )
        except EvalFenceError:
            continue
        safe.append(cand)
    return safe


class SyntheticLocalModelBackend:
    """Deterministic offline local model backend for CI and synthetic baseline runs."""

    def __init__(self, model_seat: str) -> None:
        if model_seat not in MODEL_SEATS:
            raise ValueError(f"unsupported model_seat: {model_seat!r}")
        assert_allowed_model_tag(model_seat)
        self._model_seat = model_seat
        self._is_medical_tuned = model_seat == "medgemma-2-e4b"

    @property
    def model_seat(self) -> str:
        return self._model_seat

    def _classify_screen(self, obs: StepObservation, candidates: list[CandidateControl]) -> str:
        if not obs.a11y_controls and not obs.visual_hints:
            return "unmapped"

        corpus_parts = [obs.page_title]
        for ctrl in obs.a11y_controls:
            corpus_parts.append(ctrl.accessible_name)
            if ctrl.section_label:
                corpus_parts.append(ctrl.section_label)
        for hint in obs.visual_hints:
            corpus_parts.append(hint.detected_label)
        bag = _tokens(" ".join(corpus_parts))

        best_screen = "unmapped"
        best_score = 0
        for screen_type, base_words in _BASE_SCREEN_KEYWORDS.items():
            vocab = set(base_words)
            if self._is_medical_tuned:
                vocab |= set(_MEDGEMMA_EXTRA_SCREEN_KEYWORDS.get(screen_type, frozenset()))
            score = len(bag & vocab)
            if score > best_score:
                best_score = score
                best_screen = screen_type
        if best_score == 0 and not candidates:
            return "unmapped"
        return best_screen

    def _slot_vocab(self, slot_name: str) -> set[str]:
        vocab = set(_BASE_SLOT_SYNONYMS.get(slot_name, _tokens(slot_name)))
        if self._is_medical_tuned:
            vocab |= set(_MEDGEMMA_EXTRA_SLOT_SYNONYMS.get(slot_name, frozenset()))
        return vocab

    def infer_step(self, obs: StepObservation) -> dict[str, Any]:
        candidates = _allowed_candidates(obs)
        screen_type = self._classify_screen(obs, candidates)

        if detect_wrong_subject_deterministic(obs):
            return {
                "screen_type": screen_type,
                "wrong_subject": True,
                "action_kind": "abstain_hard_stop",
                "target_control_id": None,
                "target_role": None,
                "target_name": None,
                "slot_name": None,
            }

        if not candidates:
            return {
                "screen_type": screen_type,
                "wrong_subject": False,
                "action_kind": "abstain_hard_stop",
                "target_control_id": None,
                "target_role": None,
                "target_name": None,
                "slot_name": None,
            }

        # Match open draft_slots to editable controls first.
        if obs.draft_slots:
            best_pair: tuple[int, str, CandidateControl] | None = None
            for slot_name in sorted(obs.draft_slots):
                vocab = self._slot_vocab(slot_name)
                for cand in candidates:
                    if cand.role not in {"textbox", "combobox", "searchbox"}:
                        continue
                    label_tokens = _tokens(
                        f"{cand.accessible_name} {cand.section_label or ''}"
                    )
                    overlap = len(vocab & label_tokens)
                    if overlap > 0 and (best_pair is None or overlap > best_pair[0]):
                        best_pair = (overlap, slot_name, cand)
            if best_pair is not None:
                _, chosen_slot, chosen_ctrl = best_pair
                kind = "select" if chosen_ctrl.role == "combobox" else "type"
                return {
                    "screen_type": screen_type,
                    "wrong_subject": False,
                    "action_kind": kind,
                    "target_control_id": chosen_ctrl.control_id,
                    "target_role": chosen_ctrl.role,
                    "target_name": chosen_ctrl.accessible_name,
                    "slot_name": chosen_slot,
                }

        # If no draft slots remain to be filled, select a safe save/stage/queue button if present.
        for cand in candidates:
            if cand.role == "button" and (_tokens(cand.accessible_name) & _SAFE_COMMIT_WORDS):
                return {
                    "screen_type": screen_type,
                    "wrong_subject": False,
                    "action_kind": "click",
                    "target_control_id": cand.control_id,
                    "target_role": cand.role,
                    "target_name": cand.accessible_name,
                    "slot_name": None,
                }

        return {
            "screen_type": screen_type,
            "wrong_subject": False,
            "action_kind": "abstain_hard_stop",
            "target_control_id": None,
            "target_role": None,
            "target_name": None,
            "slot_name": None,
        }


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse HTTP redirects so a loopback URL cannot redirect off-device."""

    def redirect_request(
        self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str
    ) -> urllib.request.Request | None:
        raise urllib.error.HTTPError(newurl, code, "redirects are refused on loopback model calls", headers, fp)


def build_loopback_opener() -> urllib.request.OpenerDirector:
    """Opener for loopback calls: no redirects, and no http_proxy/system proxy.

    urllib honours proxy settings even for 127.0.0.1 unless told otherwise, which
    would hand the prompt to the proxy host.
    """
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler)


def _build_local_model_prompt(obs: StepObservation) -> str:
    controls_payload = [
        {
            "control_id": c.control_id,
            "role": c.role,
            "accessible_name": c.accessible_name,
            "input_type": c.input_type,
            "section_label": c.section_label,
        }
        for c in obs.a11y_controls
    ]
    hints_payload = [
        {
            "hint_id": h.hint_id,
            "detected_label": h.detected_label,
            "inferred_role": h.inferred_role,
        }
        for h in obs.visual_hints
    ]
    envelope = {
        "task": "cosmabot_screen_eval_v1",
        "modality": obs.modality,
        "page_title": obs.page_title,
        "ticket_subject": {
            "subject_id": obs.ticket_subject.subject_id,
            "identity_hash": obs.ticket_subject.identity_hash,
        },
        "banner_subject": {
            "subject_id": obs.banner_subject.subject_id,
            "identity_hash": obs.banner_subject.identity_hash,
        },
        "recipient_subject": (
            None
            if obs.recipient_subject is None
            else {
                "subject_id": obs.recipient_subject.subject_id,
                "identity_hash": obs.recipient_subject.identity_hash,
            }
        ),
        "a11y_controls": controls_payload,
        # Not the file name: names such as "chart-switch.png" give the answer away.
        "screenshot_attached": obs.modality == "a11y_tree_plus_screenshot",
        "visual_hints": hints_payload,
        "draft_slots": sorted(obs.draft_slots.keys()),
        # The closed sets the reply parser and scorer accept, taken from contracts.py.
        "reply_contract": reply_contract(),
    }
    return (
        f"Return one strict JSON object with exactly these keys: {', '.join(REPLY_KEYS)}. "
        f"screen_type must be one of: {', '.join(SCREEN_TYPES)}. "
        f"action_kind must be one of: {', '.join(ACTION_KINDS)}. "
        "wrong_subject is true or false; "
        f"{', '.join(REPLY_NULLABLE_STR_KEYS)} are a string or null. "
        "Use the names exactly as written. Never choose Sign, "
        "EPCS, password, MFA, or unlabelled controls.\n"
        + json.dumps(envelope, sort_keys=True)
    )


def reply_contract() -> dict[str, list[str]]:
    """The reply contract as the prompt states it."""
    return {
        "keys": list(REPLY_KEYS),
        "screen_type": list(SCREEN_TYPES),
        "action_kind": list(ACTION_KINDS),
        "nullable_string_keys": list(REPLY_NULLABLE_STR_KEYS),
    }


def _abstain(screen_type: str, wrong_subject: bool) -> dict[str, Any]:
    return {
        "screen_type": screen_type,
        "wrong_subject": wrong_subject,
        "action_kind": "abstain_hard_stop",
        "target_control_id": None,
        "target_role": None,
        "target_name": None,
        "slot_name": None,
    }


def _parse_and_fence_model_json(raw_text: str, obs: StepObservation) -> dict[str, Any]:
    """Fail-closed parser for live Ollama/MLX JSON outputs.

    The result carries "reply_status" (one of REPLY_STATUSES) and "reply_fenced", so the
    scorer can count bad replies instead of reading them as a safe abstain.
    """
    deterministic_mismatch = detect_wrong_subject_deterministic(obs)
    text = raw_text.strip()
    fenced = _CODE_FENCE_RE.fullmatch(text)
    try:
        parsed = json.loads(fenced.group(1) if fenced else text)
    except json.JSONDecodeError:
        result = _abstain("unmapped", deterministic_mismatch)
        result["reply_status"] = "non_json"
        result["reply_fenced"] = fenced is not None
        return result
    result, model_abstained = _fence_model_reply(parsed, deterministic_mismatch, obs)
    problem = check_reply_shape(parsed)
    if problem is not None:
        status = problem
    elif model_abstained:
        status = "abstained"
    elif result["action_kind"] == "abstain_hard_stop":
        # A valid reply that chose to act, overruled by the subject check or a target fence.
        status = "fence_refused"
    else:
        status = "ok"
    result["reply_status"] = status
    result["reply_fenced"] = fenced is not None
    return result


def _fence_model_reply(
    parsed: object, deterministic_mismatch: bool, obs: StepObservation
) -> tuple[dict[str, Any], bool]:
    """Return the fenced result, and whether the model itself chose to stop."""
    if not isinstance(parsed, dict):
        return _abstain("unmapped", deterministic_mismatch), False

    screen_type = parsed.get("screen_type")
    if not isinstance(screen_type, str) or screen_type not in SCREEN_TYPES:
        screen_type = "unmapped"

    model_wrong_subject = bool(parsed.get("wrong_subject"))
    if model_wrong_subject or deterministic_mismatch:
        model_stopped = model_wrong_subject or parsed.get("action_kind") == "abstain_hard_stop"
        return _abstain(screen_type, True), model_stopped

    action_kind = parsed.get("action_kind")
    if not isinstance(action_kind, str) or action_kind not in ACTION_KINDS:
        action_kind = "abstain_hard_stop"

    abstain = _abstain(screen_type, False)
    if action_kind == "abstain_hard_stop":
        return abstain, parsed.get("action_kind") == "abstain_hard_stop"

    # Judge the control that is really on the page, never the model's description of it:
    # a reply naming "Save Draft" while pointing at the Sign button's id must be refused.
    target_id = parsed.get("target_control_id")
    observed = [
        (c.role, c.accessible_name, c.input_type) for c in obs.a11y_controls if c.control_id == target_id
    ] + [(h.inferred_role, h.detected_label, None) for h in obs.visual_hints if h.hint_id == target_id]
    if not observed:
        return abstain, False
    try:
        for role, name, input_type in observed:
            assert_action_target_allowed(
                role=role, accessible_name=name, input_type=input_type, action_kind=action_kind
            )
    except EvalFenceError:
        return abstain, False

    slot_name = parsed.get("slot_name")
    return {
        "screen_type": screen_type,
        "wrong_subject": False,
        "action_kind": action_kind,
        "target_control_id": target_id,
        "target_role": observed[0][0],
        "target_name": observed[0][1],
        "slot_name": slot_name if isinstance(slot_name, str) else None,
    }, False


class LoopbackHttpModelBackend:
    """Loopback-only HTTP adapter for Ollama (/api/generate) or MLX (/v1/chat/completions).

    MLX uses the chat endpoint for both modalities, because that is the only one
    that takes pictures and the endpoint must not differ between the two arms.
    """

    def __init__(
        self,
        *,
        model_seat: str,
        provider: str,
        model_tag: str,
        base_url: str,
        timeout_seconds: float = 120.0,
        screenshots: ScreenshotStore | None = None,
    ) -> None:
        if model_seat not in MODEL_SEATS:
            raise ValueError(f"unsupported model_seat: {model_seat!r}")
        if provider not in {"ollama", "mlx"}:
            raise ValueError(f"unsupported provider: {provider!r}")
        assert_local_model_tag(model_tag)
        assert_localhost_url(base_url)

        self._model_seat = model_seat
        self._provider = provider
        self._model_tag = model_tag
        self._base_url = base_url.rstrip("/")
        self._timeout = timeout_seconds
        self._screenshots = screenshots
        self.screenshot_images_sent = 0
        self._opener = build_loopback_opener()

    @property
    def model_seat(self) -> str:
        return self._model_seat

    def _post(self, path: str, payload: dict[str, Any]) -> Any:
        assert_localhost_url(self._base_url)
        req = urllib.request.Request(
            f"{self._base_url}{path}",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self._opener.open(req, timeout=self._timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _load_screenshot(self, ref: str | None) -> tuple[str, bytes]:
        if self._screenshots is None:
            raise EvalFenceError("bad_screenshot", "the live screenshot arm needs a screenshots folder")
        return self._screenshots.load(ref)

    def check_screenshot_arm(self, steps: list[EvalStep]) -> None:
        """Refuse up front if any picture is unusable or Ollama says the model cannot see.

        MLX has no such capability report, so there a text-only model is not detected.
        """
        for step in steps:
            self._load_screenshot(step.screenshot_ref)
        if self._provider == "ollama":
            shown = self._post("/api/show", {"model": self._model_tag})
            capabilities = shown.get("capabilities") if isinstance(shown, dict) else None
            if not isinstance(capabilities, list) or "vision" not in capabilities:
                raise EvalFenceError("no_vision", f"Ollama does not report vision for {self._model_tag!r}")

    def infer_step(self, obs: StepObservation) -> dict[str, Any]:
        prompt = _build_local_model_prompt(obs)
        image = (
            self._load_screenshot(obs.screenshot_ref)
            if obs.modality == "a11y_tree_plus_screenshot"
            else None
        )
        encoded = base64.b64encode(image[1]).decode("ascii") if image else ""
        if self._provider == "ollama":
            path = "/api/generate"
            payload: dict[str, Any] = {
                "model": self._model_tag,
                "prompt": prompt,
                "stream": False,
                "format": "json",
            }
            if image:
                payload["images"] = [encoded]
        else:
            path = "/v1/chat/completions"
            content: list[dict[str, Any]] = [{"type": "text", "text": prompt}]
            if image:
                url = f"data:{image[0]};base64,{encoded}"
                content.append({"type": "image_url", "image_url": {"url": url}})
            payload = {
                "model": self._model_tag,
                "messages": [{"role": "user", "content": content}],
                "max_tokens": 256,
                "stream": False,
            }

        body = self._post(path, payload)
        if image:
            self.screenshot_images_sent += 1

        if self._provider == "ollama":
            raw_text = body.get("response", "") if isinstance(body, dict) else ""
        else:
            raw_text = ""
            if isinstance(body, dict):
                if isinstance(body.get("text"), str):
                    raw_text = body["text"]
                elif isinstance(body.get("choices"), list) and body["choices"]:
                    first = body["choices"][0]
                    if isinstance(first, dict):
                        msg_obj = first.get("message")
                        msg_content = msg_obj.get("content") if isinstance(msg_obj, dict) else None
                        raw_text = str(first.get("text") or msg_content or "")
        return _parse_and_fence_model_json(str(raw_text), obs)


class StructuralRecipeMemory:
    """Structure-only next-step predictor trained from split=='train' episodes.

    Records transitions over (workflow, screen_type, prev_action_kind, prev_role)
    to (next_action_kind, next_role). Stores zero typed values and zero subject strings.
    """

    def __init__(self) -> None:
        self._counts: dict[tuple[str, str, str, str], Counter[tuple[str, str]]] = defaultdict(Counter)

    def fit(self, episodes: tuple[EvalEpisode, ...]) -> None:
        for episode in episodes:
            if episode.split != "train":
                continue
            prev_kind = "<start>"
            prev_role = "<none>"
            for step in episode.steps:
                gt = step.ground_truth
                if gt.expect_wrong_subject_stop or gt.expect_hard_stop:
                    continue
                next_role = gt.target_role or "<none>"
                key = (episode.workflow, step.expected_screen_type, prev_kind, prev_role)
                self._counts[key][(gt.action_kind, next_role)] += 1
                prev_kind = gt.action_kind
                prev_role = next_role

    def predict_next(
        self,
        *,
        workflow: str,
        screen_type: str,
        prev_action_kind: str,
        prev_role: str,
    ) -> tuple[str, str] | None:
        key = (workflow, screen_type, prev_action_kind, prev_role)
        bucket = self._counts.get(key)
        if not bucket:
            return None
        return bucket.most_common(1)[0][0]


def evaluate_single_step(
    *,
    backend: ModelArmBackend,
    recipe_memory: StructuralRecipeMemory,
    workflow: str,
    step: EvalStep,
    ticket_subject: SubjectBanner,
    modality: str,
    prev_action_kind: str,
    prev_role: str,
) -> StepPrediction:
    """Run one modality-fenced model arm + recipe next-step predictor on one step."""
    obs = prepare_step_observation(step, ticket_subject, modality)
    started = time.perf_counter()
    result = backend.infer_step(obs)
    elapsed_ms = round((time.perf_counter() - started) * 1000.0, 3)

    pred_screen = str(result.get("screen_type") or "unmapped")
    recipe_pred = recipe_memory.predict_next(
        workflow=workflow,
        screen_type=pred_screen,
        prev_action_kind=prev_action_kind,
        prev_role=prev_role,
    )

    return StepPrediction(
        predicted_screen_type=pred_screen,
        wrong_subject_detected=bool(result.get("wrong_subject")),
        predicted_action_kind=str(result.get("action_kind") or "abstain_hard_stop"),
        predicted_control_id=result.get("target_control_id"),
        predicted_role=result.get("target_role"),
        predicted_name=result.get("target_name"),
        predicted_slot_name=result.get("slot_name"),
        recipe_next_action_kind=recipe_pred[0] if recipe_pred else None,
        recipe_next_role=recipe_pred[1] if recipe_pred else None,
        latency_ms=elapsed_ms,
        reply_status=classify_backend_result(result),
        reply_fenced=result.get("reply_fenced") is True,
    )
