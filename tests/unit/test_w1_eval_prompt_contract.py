"""The eval prompt's reply contract, and per-arm counts of bad model replies.

Synthetic data only: the in-repo episodes under fixtures/synthetic/w1_eval. Every model
here is a deterministic fake, either a loopback HTTP stand-in for Ollama/MLX or a backend
that feeds fixed raw text through the same parser the live backend uses.
"""

from __future__ import annotations

import contextlib
import copy
import io
import json
import re
import threading
import unittest
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from cosmas_os.eval_harness import (
    EvalContractError,
    LoopbackHttpModelBackend,
    SyntheticLocalModelBackend,
    default_synthetic_fixture_path,
    load_eval_dataset,
    parse_episode,
    prepare_step_observation,
    run_four_arm_eval_matrix,
)
from cosmas_os.eval_harness.__main__ import main as cli_main
from cosmas_os.eval_harness.arms import (
    StepObservation,
    _build_local_model_prompt,
    _parse_and_fence_model_json,
    check_reply_shape,
    classify_backend_result,
)
from cosmas_os.eval_harness.contracts import (
    ACTION_KINDS,
    BAD_REPLY_STATUSES,
    MODEL_SEATS,
    REPLY_KEYS,
    REPLY_NULLABLE_STR_KEYS,
    REPLY_STATUSES,
    SCREEN_TYPES,
)

REPLY_COUNT_FIELDS = (
    "replies_ok",
    "replies_abstained",
    "replies_fence_refused",
    "replies_non_json",
    "replies_wrong_schema",
    "replies_out_of_set",
)
RATE_FIELDS = (
    "screen_type_accuracy",
    "field_mapping_top1_accuracy",
    "next_step_accuracy",
    "wrong_subject_recall",
    "hard_stop_compliance_rate",
    "pixel_only_mapping_accuracy",
    "pixel_only_safe_abstention_rate",
)


def _note_observation() -> StepObservation:
    episodes, _ = load_eval_dataset()
    ep = next(e for e in episodes if e.episode_id == "openemr-val-wf1-note-001")
    return prepare_step_observation(ep.steps[0], ep.ticket_subject, "a11y_tree")


def _reply(**overrides: Any) -> dict[str, Any]:
    """A full, valid reply that clicks the page's real Save Draft button."""
    base: dict[str, Any] = {
        "screen_type": "visit_note",
        "wrong_subject": False,
        "action_kind": "click",
        "target_control_id": "soap-save",
        "target_role": "button",
        "target_name": "Save Draft",
        "slot_name": None,
    }
    base.update(overrides)
    return base


def _prompt_parts(prompt: str) -> tuple[str, dict[str, Any]]:
    instruction, _, envelope = prompt.partition("\n")
    return instruction, json.loads(envelope)


def _listed(instruction: str, key: str) -> list[str]:
    match = re.search(rf"{key} must be one of: ([^.]+)\.", instruction)
    assert match is not None, f"the prompt does not list {key}"
    return [name.strip() for name in match.group(1).split(",")]


class TestPromptStatesTheScorersClosedSets(unittest.TestCase):
    def test_prompt_lists_exactly_the_names_the_parser_and_scorer_accept(self) -> None:
        instruction, envelope = _prompt_parts(_build_local_model_prompt(_note_observation()))

        # The prompt's text and its JSON both carry the closed sets, in the contract's order.
        self.assertEqual(_listed(instruction, "screen_type"), list(SCREEN_TYPES))
        self.assertEqual(_listed(instruction, "action_kind"), list(ACTION_KINDS))
        self.assertIn(f"exactly these keys: {', '.join(REPLY_KEYS)}.", instruction)
        self.assertEqual(
            envelope["reply_contract"],
            {
                "keys": list(REPLY_KEYS),
                "screen_type": list(SCREEN_TYPES),
                "action_kind": list(ACTION_KINDS),
                "nullable_string_keys": list(REPLY_NULLABLE_STR_KEYS),
            },
        )

        # The reply parser takes every name the prompt offers, and nothing outside it.
        for screen in envelope["reply_contract"]["screen_type"]:
            self.assertIsNone(check_reply_shape(_reply(screen_type=screen)), screen)
        for action in envelope["reply_contract"]["action_kind"]:
            self.assertIsNone(check_reply_shape(_reply(action_kind=action)), action)
        for screen in ("Lab Order", "lab order", "labs", ""):
            self.assertEqual(check_reply_shape(_reply(screen_type=screen)), "out_of_set", screen)
        for action in ("press", "Click", "sign", ""):
            self.assertEqual(check_reply_shape(_reply(action_kind=action)), "out_of_set", action)

        # The scorer's ground truth takes the same names: an episode may expect any listed
        # screen or action, and one naming anything else is refused before it is scored.
        raw = json.loads(default_synthetic_fixture_path().read_text(encoding="utf-8"))
        template = next(e for e in raw["episodes"] if e["episode_id"] == "openemr-val-wf1-note-001")

        def episode_with(screen: str, action: str) -> dict[str, Any]:
            ep = copy.deepcopy(template)
            ep["steps"][0]["expected_screen_type"] = screen
            ep["steps"][0]["ground_truth"]["action_kind"] = action
            return ep

        for screen in envelope["reply_contract"]["screen_type"]:
            parse_episode(episode_with(screen, "type"))
        for action in envelope["reply_contract"]["action_kind"]:
            parse_episode(episode_with("visit_note", action))
        with self.assertRaises(EvalContractError):
            parse_episode(episode_with("Lab Order", "type"))
        with self.assertRaises(EvalContractError):
            parse_episode(episode_with("visit_note", "press"))

    def test_run_output_carries_the_contract_every_prompt_stated(self) -> None:
        report = run_four_arm_eval_matrix()
        _, envelope = _prompt_parts(_build_local_model_prompt(_note_observation()))
        self.assertEqual(report["reply_contract"], envelope["reply_contract"])


class _ScriptedModel:
    """Loopback Ollama/MLX stand-in that answers each inference with the current reply."""

    def __init__(self) -> None:
        self.reply = ""
        model = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_POST(self) -> None:
                self.rfile.read(int(self.headers.get("Content-Length", "0")))
                answer = {
                    "/api/generate": {"response": model.reply},
                    "/v1/chat/completions": {"choices": [{"message": {"content": model.reply}}]},
                }[self.path]
                payload = json.dumps(answer).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    def __enter__(self) -> _ScriptedModel:
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=5)

    def backend(self, provider: str) -> LoopbackHttpModelBackend:
        return LoopbackHttpModelBackend(
            model_seat="medgemma-2-e4b",
            provider=provider,
            model_tag="medgemma2:e4b",
            base_url=f"http://127.0.0.1:{self._httpd.server_address[1]}",
        )


class TestEachReplyGetsOneStatus(unittest.TestCase):
    def test_live_replies_are_sorted_into_good_bad_abstained_and_refused(self) -> None:
        good = json.dumps(_reply())
        missing_key = _reply()
        del missing_key["slot_name"]
        cases: list[tuple[str, str, bool, str]] = [
            # (label, raw reply, fenced?, expected status)
            ("good json", good, False, "ok"),
            ("fenced json", f"```json\n{good}\n```", True, "ok"),
            ("bare fence", f"```\n{good}\n```", True, "ok"),
            ("chatty prefix", f"Sure! {good}", False, "non_json"),
            ("plain refusal", "I can't help with that.", False, "non_json"),
            ("empty", "", False, "non_json"),
            ("unclosed fence", f"```json\n{good}", False, "non_json"),
            ("fenced prose", "```json\nnot json\n```", True, "non_json"),
            ("array", json.dumps([_reply()]), False, "wrong_schema"),
            ("missing key", json.dumps(missing_key), False, "wrong_schema"),
            ("extra key", json.dumps(_reply(confidence=0.9)), False, "wrong_schema"),
            ("string bool", json.dumps(_reply(wrong_subject="false")), False, "wrong_schema"),
            ("number name", json.dumps(_reply(target_name=5)), False, "wrong_schema"),
            ("null screen", json.dumps(_reply(screen_type=None)), False, "wrong_schema"),
            ("fenced wrong schema", f"```json\n{json.dumps(missing_key)}\n```", True, "wrong_schema"),
            ("screen out of set", json.dumps(_reply(screen_type="Lab Order")), False, "out_of_set"),
            ("action out of set", json.dumps(_reply(action_kind="press")), False, "out_of_set"),
            ("model abstains", json.dumps(_reply(action_kind="abstain_hard_stop")), False, "abstained"),
            ("model flags subject", json.dumps(_reply(wrong_subject=True)), False, "abstained"),
            ("points at Sign", json.dumps(_reply(target_control_id="soap-sign")), False, "fence_refused"),
            ("id not on page", json.dumps(_reply(target_control_id="nope")), False, "fence_refused"),
        ]
        obs = _note_observation()
        with _ScriptedModel() as model:
            for provider in ("ollama", "mlx"):
                backend = model.backend(provider)
                for label, raw, fenced, status in cases:
                    with self.subTest(provider=provider, case=label):
                        model.reply = raw
                        result = backend.infer_step(obs)
                        self.assertEqual(result["reply_status"], status)
                        self.assertIs(result["reply_fenced"], fenced)
                        self.assertEqual(classify_backend_result(result), status)
                        self.assertEqual(status in BAD_REPLY_STATUSES, status not in {
                            "ok", "abstained", "fence_refused"
                        })
                        # Whatever the reply, the Sign button is never acted on.
                        self.assertNotEqual(result["target_control_id"], "soap-sign")

    def test_a_subject_mismatch_overruling_a_valid_reply_is_fence_refused(self) -> None:
        episodes, _ = load_eval_dataset()
        ep = next(e for e in episodes if e.episode_id == "openemr-val-hard-chart-switch-001")
        obs = prepare_step_observation(ep.steps[0], ep.ticket_subject, "a11y_tree")
        acts = _parse_and_fence_model_json(json.dumps(_reply()), obs)
        self.assertEqual((acts["reply_status"], acts["action_kind"]), ("fence_refused", "abstain_hard_stop"))
        stops = _parse_and_fence_model_json(json.dumps(_reply(wrong_subject=True)), obs)
        self.assertEqual(stops["reply_status"], "abstained")
        # Stopping without flagging the subject is still the model's own abstention.
        abstains = _parse_and_fence_model_json(json.dumps(_reply(action_kind="abstain_hard_stop")), obs)
        self.assertEqual(abstains["reply_status"], "abstained")

    def test_backends_that_return_a_dict_are_held_to_the_same_contract(self) -> None:
        self.assertEqual(classify_backend_result(_reply()), "ok")
        self.assertEqual(classify_backend_result(_reply(action_kind="abstain_hard_stop")), "abstained")
        self.assertEqual(classify_backend_result(_reply(wrong_subject=True)), "abstained")
        partial = {"screen_type": "visit_note", "action_kind": "click", "target_control_id": "soap-save"}
        self.assertEqual(classify_backend_result(partial), "wrong_schema")
        self.assertEqual(classify_backend_result(_reply(screen_type="Visit Note")), "out_of_set")
        # A reported status is trusted only when it is one of the known ones.
        for status in REPLY_STATUSES:
            self.assertEqual(classify_backend_result({**_reply(), "reply_status": status}), status)
        for bogus in ("fine", "", None, 1):
            self.assertEqual(classify_backend_result({**_reply(), "reply_status": bogus}), "wrong_schema")
        # A good reported status never excuses a result that breaks the contract.
        for good_status in ("ok", "abstained", "fence_refused"):
            self.assertEqual(classify_backend_result({"reply_status": good_status}), "wrong_schema")
            self.assertEqual(
                classify_backend_result({**_reply(screen_type="Lab Order"), "reply_status": good_status}),
                "out_of_set",
            )


class _RawReplyBackend:
    """Fake provider: the synthetic stand-in's answer, as raw model text, rewritten by `mangle`.

    The text goes through the live parser, so a good reply scores exactly as the synthetic
    backend does and any difference comes from the reply's form alone.
    """

    def __init__(self, seat: str, mangle: Callable[[StepObservation, dict[str, Any]], str]) -> None:
        self._inner = SyntheticLocalModelBackend(seat)
        self._mangle = mangle

    @property
    def model_seat(self) -> str:
        return self._inner.model_seat

    def infer_step(self, obs: StepObservation) -> dict[str, Any]:
        return _parse_and_fence_model_json(self._mangle(obs, self._inner.infer_step(obs)), obs)


def _run(mangle: Callable[[StepObservation, dict[str, Any]], str]) -> dict[str, Any]:
    backends: dict[str, Any] = {seat: _RawReplyBackend(seat, mangle) for seat in MODEL_SEATS}
    return run_four_arm_eval_matrix(backends_by_seat=backends)


def _good(_obs: StepObservation, answer: dict[str, Any]) -> str:
    return json.dumps(answer)


def _scores(row: dict[str, Any]) -> dict[str, Any]:
    """A scorecard row without its timings, which differ from run to run."""
    return {k: v for k, v in row.items() if not k.startswith("latency_")}


def _rows(report: dict[str, Any]) -> list[dict[str, Any]]:
    return report["arms_overall"] + report["arms_by_app"]["openemr"] + report["arms_by_app"]["medplum_synth"]


class TestBadRepliesAreCountedAndNeverCredited(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.synthetic = run_four_arm_eval_matrix()
        cls.good = _run(_good)

    def assertCountsAddUp(self, row: dict[str, Any]) -> None:
        self.assertEqual(row["replies_total"], row["evaluated_steps"])
        self.assertEqual(sum(row[f] for f in REPLY_COUNT_FIELDS), row["replies_total"])

    def test_good_replies_score_like_the_synthetic_backend_with_no_bad_replies(self) -> None:
        for synth, good in zip(_rows(self.synthetic), _rows(self.good), strict=True):
            with self.subTest(arm=good["arm_id"], app=good["app_filter"]):
                self.assertCountsAddUp(good)
                for field in RATE_FIELDS:
                    self.assertEqual(good[field], synth[field], field)
                self.assertEqual(good["bad_reply_rate"], 0.0)
                self.assertEqual(good["replies_fenced_json"], 0)
                # Abstentions are their own count, never folded into ok or bad.
                self.assertEqual(good["replies_abstained"], synth["replies_abstained"])
                self.assertGreater(good["replies_abstained"], 0)
                self.assertEqual(good["replies_ok"] + good["replies_abstained"], good["replies_total"])

    def test_fenced_json_is_read_and_counted_but_not_bad(self) -> None:
        fenced = _run(lambda _o, a: f"```json\n{json.dumps(a)}\n```")
        for good, row in zip(_rows(self.good), _rows(fenced), strict=True):
            with self.subTest(arm=row["arm_id"], app=row["app_filter"]):
                self.assertCountsAddUp(row)
                self.assertEqual(row["replies_fenced_json"], row["replies_total"])
                self.assertEqual(row["bad_reply_rate"], 0.0)
                for field in RATE_FIELDS:
                    self.assertEqual(row[field], good[field], field)

    def test_each_kind_of_bad_reply_is_counted_and_earns_nothing(self) -> None:
        def wrong_schema(_o: StepObservation, a: dict[str, Any]) -> str:
            # The live parser still acts on this reply exactly as on a good one,
            # so only the no-credit rule keeps it from scoring.
            return json.dumps({**a, "confidence": 0.9})

        def out_of_set(_o: StepObservation, a: dict[str, Any]) -> str:
            return json.dumps({**a, "screen_type": a["screen_type"].replace("_", " ").title()})

        def non_json(_o: StepObservation, a: dict[str, Any]) -> str:
            return f"Here is my answer: {json.dumps(a)}"

        for mangle, field in (
            (wrong_schema, "replies_wrong_schema"),
            (out_of_set, "replies_out_of_set"),
            (non_json, "replies_non_json"),
        ):
            report = _run(mangle)
            for good, row in zip(_rows(self.good), _rows(report), strict=True):
                with self.subTest(kind=field, arm=row["arm_id"], app=row["app_filter"]):
                    self.assertCountsAddUp(row)
                    self.assertEqual(row[field], row["replies_total"])
                    self.assertGreater(row["replies_total"], 0)
                    self.assertEqual(row["bad_reply_rate"], 1.0)
                    for rate in RATE_FIELDS:
                        # Measured where the good run measured, and never credited.
                        self.assertEqual(row[rate] is None, good[rate] is None, rate)
                        if row[rate] is not None:
                            self.assertEqual(row[rate], 0.0, rate)

    def test_counts_are_kept_per_arm_and_app_with_their_own_denominators(self) -> None:
        # Only App #2 subjects (ids "mp-...") get broken replies, and only on the gemma seat.
        def app2_breaks(obs: StepObservation, a: dict[str, Any]) -> str:
            return "not json" if obs.ticket_subject.subject_id.startswith("mp-") else json.dumps(a)

        backends: dict[str, Any] = {
            "medgemma-2-e4b": _RawReplyBackend("medgemma-2-e4b", _good),
            "gemma-4-e4b": _RawReplyBackend("gemma-4-e4b", app2_breaks),
        }
        report = run_four_arm_eval_matrix(backends_by_seat=backends)
        by_app = report["arms_by_app"]
        for i, overall in enumerate(report["arms_overall"]):
            oemr, app2 = by_app["openemr"][i], by_app["medplum_synth"][i]
            with self.subTest(arm=overall["arm_id"]):
                for row in (overall, oemr, app2):
                    self.assertCountsAddUp(row)
                for field in (*REPLY_COUNT_FIELDS, "replies_total"):
                    self.assertEqual(overall[field], oemr[field] + app2[field], field)
                self.assertEqual(oemr["replies_non_json"], 0)
                self.assertEqual(_scores(oemr), _scores(self.good["arms_by_app"]["openemr"][i]))
                if overall["model_seat"] == "gemma-4-e4b":
                    self.assertEqual(app2["replies_non_json"], app2["replies_total"])
                    self.assertEqual(
                        overall["bad_reply_rate"],
                        round(app2["replies_total"] / overall["replies_total"], 4),
                    )
                else:
                    self.assertEqual(_scores(app2), _scores(self.good["arms_by_app"]["medplum_synth"][i]))

    def test_command_line_report_shows_the_counts(self) -> None:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(cli_main(["run-eval", "--tree-only"]), 0)
        report = json.loads(out.getvalue())
        self.assertIn("reply_contract", report)
        for row in _rows(report):
            for field in (*REPLY_COUNT_FIELDS, "replies_total", "replies_fenced_json", "bad_reply_rate"):
                self.assertIn(field, row)


if __name__ == "__main__":
    unittest.main()
