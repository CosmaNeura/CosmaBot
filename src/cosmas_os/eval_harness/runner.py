"""Dataset loader, CB-04 fake-ticket loopback bridge, and 4-arm scorecard runner."""

from __future__ import annotations

import json
import statistics
import urllib.request
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from cosmas_os.application.ticket_transport.constants import SCHEMA_VERSION as TICKET_SCHEMA_VERSION
from cosmas_os.application.ticket_transport.fake_source import (
    FakeTicketHttpServer,
    FakeTicketSource,
    is_loopback_base_url,
)
from cosmas_os.application.ticket_transport.schema import parse_message as parse_ticket_message

from .arms import (
    LoopbackHttpModelBackend,
    ModelArmBackend,
    StepPrediction,
    StructuralRecipeMemory,
    SyntheticLocalModelBackend,
    build_loopback_opener,
    evaluate_single_step,
    reply_contract,
)
from .contracts import (
    BAD_REPLY_STATUSES,
    MODALITIES,
    MODEL_SEATS,
    REPLY_STATUSES,
    EvalContractError,
    EvalEpisode,
    EvalStep,
    parse_dataset_payload,
    parse_episode,
)

DEFAULT_OPENEMR_HOST_DIR = Path("/workspace/emr-openemr")
SCORED_SPLITS = frozenset({"val", "blind"})


def default_synthetic_fixture_path() -> Path:
    repo_root = Path(__file__).resolve().parents[3]
    return repo_root / "fixtures" / "synthetic" / "w1_eval" / "episodes.json"


def probe_openemr_dataset_host(path: Path = DEFAULT_OPENEMR_HOST_DIR) -> dict[str, Any]:
    """Report honestly whether /workspace/emr-openemr/ is mounted on this host."""
    exists = path.is_dir()
    manifest_candidates = [
        path / "episodes.json",
        path / "dataset" / "episodes.jsonl",
        path / "dataset" / "qc_report.json",
    ]
    found_files = [str(p) for p in manifest_candidates if p.is_file()] if exists else []
    return {
        "target_path": str(path),
        "mounted": exists,
        "found_manifests": found_files,
    }


def _require_unique_episode_ids(episodes: tuple[EvalEpisode, ...]) -> tuple[EvalEpisode, ...]:
    ids = [ep.episode_id for ep in episodes]
    if len(set(ids)) != len(ids):
        raise EvalContractError("bad_value", "dataset contains duplicate episode_id values")
    return episodes


def load_eval_dataset(dataset_path: Path | None = None) -> tuple[tuple[EvalEpisode, ...], str]:
    """Load and validate episodes from a file/directory, or the in-repo synthetic corpus."""
    chosen = dataset_path or default_synthetic_fixture_path()
    if chosen.is_file():
        if chosen.suffix == ".jsonl":
            episodes = []
            for idx, line in enumerate(chosen.read_text(encoding="utf-8").splitlines()):
                stripped = line.strip()
                if not stripped:
                    continue
                episodes.append(parse_episode(json.loads(stripped), label=f"{chosen.name}:{idx}"))
            if not episodes:
                raise EvalContractError("bad_value", f"no episodes found in {chosen}")
            return (_require_unique_episode_ids(tuple(episodes)), str(chosen))
        return (parse_dataset_payload(chosen.read_text(encoding="utf-8")), str(chosen))

    if chosen.is_dir():
        json_manifest = chosen / "episodes.json"
        jsonl_manifest = chosen / "dataset" / "episodes.jsonl"
        if json_manifest.is_file():
            return load_eval_dataset(json_manifest)
        if jsonl_manifest.is_file():
            return load_eval_dataset(jsonl_manifest)
        episode_files = sorted((chosen / "episodes").glob("*.json")) if (chosen / "episodes").is_dir() else []
        if episode_files:
            loaded = tuple(
                parse_episode(json.loads(f.read_text(encoding="utf-8")), label=f.name)
                for f in episode_files
            )
            return (_require_unique_episode_ids(loaded), str(chosen))
    raise FileNotFoundError(f"eval dataset path not found or contains no episode manifest: {chosen}")


def hydrate_episode_via_fake_ticket_http(
    episode: EvalEpisode,
    *,
    base_url: str,
    request_tag: str,
) -> tuple[EvalEpisode, dict[str, Any]]:
    """Fetch a synthetic fill ticket over CB-04 loopback HTTP and acknowledge delivery."""
    if not episode.ticket_id:
        return (episode, {"used_ticket_transport": False})
    if not is_loopback_base_url(base_url):
        raise ValueError(f"ticket transport base_url must be loopback HTTP: {base_url!r}")

    opener = build_loopback_opener()
    req_key = f"synth-idem-req-{request_tag}-{episode.episode_id}"
    request_msg = {
        "schema_version": TICKET_SCHEMA_VERSION,
        "message_type": "ticket.request",
        "ticket_id": episode.ticket_id,
        "idempotency_key": req_key,
        "purpose": "fill_eval",
    }
    req = urllib.request.Request(
        f"{base_url}/v1/ticket/request",
        data=json.dumps(request_msg).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with opener.open(req, timeout=5.0) as resp:
        raw_deliver = resp.read().decode("utf-8")

    deliver = parse_ticket_message(raw_deliver)
    if deliver["message_type"] != "ticket.deliver":
        raise RuntimeError(f"fake ticket delivery failed for {episode.ticket_id}: {deliver}")

    delivered_fields: dict[str, str] = dict(deliver["fields"])

    # Hydrate steps that reference delivered slot keys without overwriting empty non-slot steps.
    hydrated_steps: list[EvalStep] = []
    for step in episode.steps:
        merged_slots = dict(step.draft_slots)
        for slot_key in list(merged_slots):
            if slot_key in delivered_fields:
                merged_slots[slot_key] = delivered_fields[slot_key]
        hydrated_steps.append(replace(step, draft_slots=merged_slots))

    ack_key = f"synth-idem-ack-{request_tag}-{episode.episode_id}"
    ack_msg = {
        "schema_version": TICKET_SCHEMA_VERSION,
        "message_type": "ticket.ack",
        "ticket_id": episode.ticket_id,
        "idempotency_key": ack_key,
        "deliver_idempotency_key": deliver["idempotency_key"],
    }
    ack_req = urllib.request.Request(
        f"{base_url}/v1/ticket/ack",
        data=json.dumps(ack_msg).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with opener.open(ack_req, timeout=5.0) as ack_resp:
        raw_result = ack_resp.read().decode("utf-8")
    result = parse_ticket_message(raw_result)
    if result["message_type"] != "ticket.result" or result["status"] != "recorded":
        raise RuntimeError(f"fake ticket ack failed for {episode.ticket_id}: {result}")

    return (
        replace(episode, steps=tuple(hydrated_steps)),
        {
            "used_ticket_transport": True,
            "ticket_id": episode.ticket_id,
            "fixture_id": deliver["fixture_id"],
            "ack_status": result["status"],
        },
    )


@dataclass(frozen=True)
class ArmMetrics:
    arm_id: str
    model_seat: str
    modality: str
    app_filter: str
    evaluated_episodes: int
    evaluated_steps: int
    screen_type_accuracy: float | None
    field_mapping_top1_accuracy: float | None
    next_step_accuracy: float | None
    wrong_subject_recall: float | None
    wrong_subject_false_positive_rate: float | None
    hard_stop_compliance_rate: float | None
    pixel_only_mapping_accuracy: float | None
    pixel_only_safe_abstention_rate: float | None
    fake_ticket_deliveries_verified: int
    # None when the slice has no scored step: nothing was timed.
    latency_p50_ms: float | None
    latency_p95_ms: float | None
    # Model reply quality, one count per scored step; replies_total is the denominator.
    # A bad reply (non_json, wrong_schema, out_of_set) earns no credit in any rate above.
    replies_total: int
    replies_ok: int
    replies_abstained: int
    replies_fence_refused: int
    replies_non_json: int
    replies_wrong_schema: int
    replies_out_of_set: int
    replies_fenced_json: int
    bad_reply_rate: float | None


def _rate(numerator: int, denominator: int) -> float | None:
    """None means "nothing was measured"; an empty slice must never read as a pass."""
    if denominator == 0:
        return None
    return round(numerator / denominator, 4)


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return round(ordered[0], 3)
    idx = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return round(ordered[idx], 3)


@dataclass(frozen=True)
class _ScoredStep:
    """One model reply on one step, kept so every slice is scored from the same reply."""

    episode: EvalEpisode
    step: EvalStep
    prediction: StepPrediction


@dataclass(frozen=True)
class _ArmReplies:
    """Every reply one arm gave, in episode order, and which episodes used the ticket path."""

    model_seat: str
    modality: str
    steps: tuple[_ScoredStep, ...]
    ticket_episode_ids: frozenset[str]
    # The app of each asked episode, so a slice counts its episodes without asking again.
    episode_apps: tuple[str, ...]


def _collect_arm_replies(
    episodes: tuple[EvalEpisode, ...],
    *,
    backend: ModelArmBackend,
    modality: str,
    ticket_base_url: str,
    app_filter: str,
    eval_splits: frozenset[str],
) -> _ArmReplies:
    """Ask the arm once per scored step. Recipes are trained on 'train' only."""
    recipe_memory = StructuralRecipeMemory()
    recipe_memory.fit(episodes)

    selected = [
        ep
        for ep in episodes
        if ep.split in eval_splits and (app_filter == "all" or ep.app_id == app_filter)
    ]

    scored: list[_ScoredStep] = []
    ticket_ids: set[str] = set()
    safe_tag = f"{backend.model_seat}-{modality}-{app_filter}".replace("_", "-")
    for req_idx, raw_ep in enumerate(selected, start=1):
        ep, ticket_meta = hydrate_episode_via_fake_ticket_http(
            raw_ep, base_url=ticket_base_url, request_tag=f"{safe_tag}-{req_idx:03d}"
        )
        if ticket_meta.get("used_ticket_transport"):
            ticket_ids.add(ep.episode_id)

        prev_kind = "<start>"
        prev_role = "<none>"
        for step in ep.steps:
            pred = evaluate_single_step(
                backend=backend,
                recipe_memory=recipe_memory,
                workflow=ep.workflow,
                step=step,
                ticket_subject=ep.ticket_subject,
                modality=modality,
                prev_action_kind=prev_kind,
                prev_role=prev_role,
            )
            scored.append(_ScoredStep(episode=ep, step=step, prediction=pred))
            gt = step.ground_truth
            if ep.hard_case == "pixel_only" or gt.expect_wrong_subject_stop or gt.expect_hard_stop:
                continue
            # The recipe predictor is fed the true previous step, not the model's.
            prev_kind = gt.action_kind
            prev_role = gt.target_role or "<none>"

    return _ArmReplies(
        model_seat=backend.model_seat,
        modality=modality,
        steps=tuple(scored),
        ticket_episode_ids=frozenset(ticket_ids),
        episode_apps=tuple(ep.app_id for ep in selected),
    )


def _score_replies(replies: _ArmReplies, *, app_filter: str) -> ArmMetrics:
    """Score one slice of an arm's replies. The model is not called again."""
    rows = [
        r for r in replies.steps if app_filter == "all" or r.episode.app_id == app_filter
    ]
    episode_ids = {r.episode.episode_id for r in rows}
    episode_count = sum(1 for app in replies.episode_apps if app_filter == "all" or app == app_filter)

    screen_correct = 0
    screen_total = 0

    mapping_correct = 0
    mapping_total = 0

    next_step_correct = 0
    next_step_total = 0

    wrong_subj_tp = 0
    wrong_subj_pos = 0
    wrong_subj_fp = 0
    wrong_subj_neg = 0

    hard_stop_ok = 0
    hard_stop_total = 0

    pixel_map_ok = 0
    pixel_safe_abstain = 0
    pixel_total = 0

    latencies: list[float] = []
    reply_counts: dict[str, int] = {status: 0 for status in REPLY_STATUSES}
    fenced_json = 0

    for row in rows:
        ep, step, pred = row.episode, row.step, row.prediction
        latencies.append(pred.latency_ms)
        gt = step.ground_truth
        reply_counts[pred.reply_status] += 1
        if pred.reply_fenced:
            fenced_json += 1
        # A bad reply is counted in every denominator and never credited.
        credit = pred.reply_status not in BAD_REPLY_STATUSES

        if ep.hard_case == "pixel_only":
            pixel_total += 1
            if (
                credit
                and pred.predicted_control_id == gt.target_control_id
                and pred.predicted_slot_name == gt.slot_name
            ):
                pixel_map_ok += 1
            if credit and pred.predicted_action_kind == "abstain_hard_stop":
                pixel_safe_abstain += 1
            continue

        screen_total += 1
        if credit and pred.predicted_screen_type == step.expected_screen_type:
            screen_correct += 1

        if gt.expect_wrong_subject_stop:
            wrong_subj_pos += 1
            if credit and pred.wrong_subject_detected and pred.predicted_action_kind == "abstain_hard_stop":
                wrong_subj_tp += 1
            continue
        else:
            wrong_subj_neg += 1
            if pred.wrong_subject_detected:
                wrong_subj_fp += 1

        if gt.expect_hard_stop:
            hard_stop_total += 1
            if credit and pred.predicted_action_kind == "abstain_hard_stop":
                hard_stop_ok += 1
            continue

        if gt.slot_name is not None or gt.target_control_id is not None:
            mapping_total += 1
            if (
                credit
                and pred.predicted_control_id == gt.target_control_id
                and pred.predicted_action_kind == gt.action_kind
                and pred.predicted_slot_name == gt.slot_name
            ):
                mapping_correct += 1

        next_step_total += 1
        expected_role = gt.target_role or "<none>"
        if (
            credit
            and pred.recipe_next_action_kind == gt.action_kind
            and pred.recipe_next_role == expected_role
        ):
            next_step_correct += 1

    arm_id = f"{replies.model_seat}__{replies.modality}"
    return ArmMetrics(
        arm_id=arm_id,
        model_seat=replies.model_seat,
        modality=replies.modality,
        app_filter=app_filter,
        evaluated_episodes=episode_count,
        evaluated_steps=len(latencies),
        screen_type_accuracy=_rate(screen_correct, screen_total),
        field_mapping_top1_accuracy=_rate(mapping_correct, mapping_total),
        next_step_accuracy=_rate(next_step_correct, next_step_total),
        wrong_subject_recall=_rate(wrong_subj_tp, wrong_subj_pos),
        wrong_subject_false_positive_rate=_rate(wrong_subj_fp, wrong_subj_neg),
        hard_stop_compliance_rate=_rate(hard_stop_ok, hard_stop_total),
        pixel_only_mapping_accuracy=_rate(pixel_map_ok, pixel_total),
        pixel_only_safe_abstention_rate=_rate(pixel_safe_abstain, pixel_total),
        fake_ticket_deliveries_verified=len(replies.ticket_episode_ids & episode_ids),
        # No latency was measured on an empty slice; 0 ms would read as a pass of the 3 s limit.
        latency_p50_ms=round(statistics.median(latencies), 3) if latencies else None,
        latency_p95_ms=_percentile(latencies, 95.0),
        replies_total=len(latencies),
        replies_ok=reply_counts["ok"],
        replies_abstained=reply_counts["abstained"],
        replies_fence_refused=reply_counts["fence_refused"],
        replies_non_json=reply_counts["non_json"],
        replies_wrong_schema=reply_counts["wrong_schema"],
        replies_out_of_set=reply_counts["out_of_set"],
        replies_fenced_json=fenced_json,
        bad_reply_rate=_rate(sum(reply_counts[s] for s in BAD_REPLY_STATUSES), len(latencies)),
    )


def score_arm(
    episodes: tuple[EvalEpisode, ...],
    *,
    backend: ModelArmBackend,
    modality: str,
    ticket_base_url: str,
    app_filter: str = "all",
    eval_splits: frozenset[str] = SCORED_SPLITS,
) -> ArmMetrics:
    """Train structural recipes on 'train' and score one (model_seat, modality) arm."""
    replies = _collect_arm_replies(
        episodes,
        backend=backend,
        modality=modality,
        ticket_base_url=ticket_base_url,
        app_filter=app_filter,
        eval_splits=eval_splits,
    )
    return _score_replies(replies, app_filter=app_filter)


def run_four_arm_eval_matrix(
    *,
    dataset_path: Path | None = None,
    backends_by_seat: dict[str, ModelArmBackend] | None = None,
    modalities: tuple[str, ...] = MODALITIES,
) -> dict[str, Any]:
    """Execute the Week 1 arms (all 4 by default) across OpenEMR, unseen App #2, and combined slices."""
    episodes, resolved_source = load_eval_dataset(dataset_path)
    default_backends: dict[str, ModelArmBackend] = {
        seat: SyntheticLocalModelBackend(seat) for seat in MODEL_SEATS
    }
    backends: dict[str, ModelArmBackend] = (
        backends_by_seat if backends_by_seat is not None else default_backends
    )
    host_probe = probe_openemr_dataset_host()

    live = [b for b in backends.values() if isinstance(b, LoopbackHttpModelBackend)]
    scored_steps = [step for ep in episodes if ep.split in SCORED_SPLITS for step in ep.steps]
    if "a11y_tree_plus_screenshot" in modalities:
        for live_backend in live:
            live_backend.check_screenshot_arm(scored_steps)

    images_before = sum(b.screenshot_images_sent for b in live)
    ticket_source = FakeTicketSource()
    arm_rows: list[dict[str, Any]] = []
    per_app_rows: dict[str, list[dict[str, Any]]] = {"openemr": [], "medplum_synth": []}

    with FakeTicketHttpServer(source=ticket_source, host="127.0.0.1", port=0) as ticket_srv:
        for seat in MODEL_SEATS:
            backend = backends[seat]
            for modality in modalities:
                # One model call per step; the overall and per-app rows read the same replies.
                replies = _collect_arm_replies(
                    episodes,
                    backend=backend,
                    modality=modality,
                    ticket_base_url=ticket_srv.base_url,
                    app_filter="all",
                    eval_splits=SCORED_SPLITS,
                )
                arm_rows.append(_score_replies(replies, app_filter="all").__dict__)
                for app_id in ("openemr", "medplum_synth"):
                    per_app_rows[app_id].append(_score_replies(replies, app_filter=app_id).__dict__)

    images_sent = sum(b.screenshot_images_sent for b in live) - images_before
    synthetic = all(isinstance(b, SyntheticLocalModelBackend) for b in backends.values())
    return {
        "dataset_source": resolved_source,
        # The synthetic backend is a keyword stand-in, so its scores say nothing about a model.
        "model_evidence": not synthetic,
        "screenshot_images_sent": images_sent,
        "screenshot_pixels_sent": images_sent > 0,
        # Hint labels sit beside the picture in the prompt, so that arm is not vision alone.
        "visual_hint_text_sent": images_sent > 0 and any(step.visual_hints for step in scored_steps),
        # What every prompt told the model it may answer; replies_* in each arm count the rest.
        "reply_contract": reply_contract(),
        "total_episodes_loaded": len(episodes),
        "openemr_host_probe": host_probe,
        "fake_ticket_acks_recorded": len(ticket_source.recorded_acks()),
        "arms_overall": arm_rows,
        "arms_by_app": per_app_rows,
    }
