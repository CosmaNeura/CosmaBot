"""Mutation-killing tests for Week 1 eval fences, contracts, 4 arms, and CB-04 bridge."""

from __future__ import annotations

import base64
import contextlib
import copy
import io
import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from unittest import mock

from cosmas_os.application.ticket_transport.fake_source import (
    FakeTicketHttpServer,
    FakeTicketSource,
)
from cosmas_os.eval_harness import (
    HARNESS_CONTRACT_VERSION,
    EvalContractError,
    EvalFenceError,
    LoopbackHttpModelBackend,
    SyntheticLocalModelBackend,
    assert_action_target_allowed,
    assert_allowed_eval_subject,
    assert_allowed_model_tag,
    assert_local_model_tag,
    assert_localhost_url,
    assert_no_forbidden_phi_patterns,
    default_synthetic_fixture_path,
    load_eval_dataset,
    parse_dataset_payload,
    parse_episode,
    prepare_step_observation,
    run_four_arm_eval_matrix,
    score_arm,
)
from cosmas_os.eval_harness.__main__ import main
from cosmas_os.eval_harness.screenshots import MAX_SCREENSHOT_BYTES, ScreenshotStore

_RUNTIME_HOST_DIR = Path(__file__).resolve().parents[2] / "clients" / "desktop" / "runtime-host"

# The eval harness compares candidate models on John's Mac; the runtime host ships none yet.
_EVAL_ONLY_LIVE_TAGS = frozenset(
    {
        "medgemma2:e4b",
        "gemma4:e4b",
        "medgemma-2-e4b-it-4bit",
        "gemma-4-e4b-it-4bit",
        "Local-Runtime",
        "local-runtime:latest",
        "yield-local:4b",
        "cloudy-local:4b",
        "bernie-local:4b",
        "kimiko-7b",
        "run-step-1000:latest",
        "seedling-local:4b",
    }
)

# One refused tag per family name added in w1-eval-origin-fence. Each tag is caught by its own
# family's entry alone, so deleting that entry from subject_fences.py fails the test.
_ADDED_FAMILY_REFUSED_TAGS: dict[str, tuple[str, ...]] = {
    "moonshot": ("moonshotai/Moonshot-v1",),
    "kimi": ("kimi-k2:1t", "Kimi_K2", "local.kimi", "kimi.x"),
    "kimi-k": ("kimik2",),
    "minimax": ("minimax-m2:230b",),
    "minimaxai": ("MiniMaxAI/SomeModel",),
    "hailuo": ("hailuo-02",),
    "abab": ("abab6.5s-chat",),
    "hunyuan": ("hunyuan:7b",),
    "tencent": ("tencent/SongGeneration",),
    "baidu": ("baidu/Qianfan-VL-8B",),
    "ernie": ("ernie-4.5:21b", "local/ERNIE"),
    "codegeex": ("codegeex4:9b",),
    "cogvlm": ("cogvlm2:19b",),
    "cogagent": ("cogagent-9b",),
    "cogview": ("cogview4-6b",),
    "zhipu": ("zhipu-local:9b",),
    "thudm": ("THUDM/LongWriter-llama3.1-8b",),
    "zai-org": ("zai-org/autoglm-phone-9b",),
    "doubao": ("doubao-1.5-pro",),
    "bytedance": ("ByteDance/Sa2VA-4B",),
    "seed": ("seed-oss:36b", "seed-coder:8b", "Seed1.5-VL", "org/seed-oss", "seed-tts", "seed-vl", "seed-asr", "seed-x", "SeedVR2"),
    "stepfun": ("stepfun-ai/GOT-OCR2_0",),
    "step": ("step3:latest", "step-audio-tts-3b", "local/step3", "step-video-t2v"),
    "skywork": ("Skywork/Skywork-Reward-V2",),
    "xverse": ("xverse-13b",),
    "telechat": ("Tele-AI/TeleChat2-7B",),
    "aquila": ("aquila2:7b",),
    "baai": ("BAAI/Emu3-Gen",),
    "bge": ("bge-m3:567m",),
    "pangu": ("pangu-pro-moe:72b",),
    "internvl": ("OpenGVLab/InternVL3-8B",),
    "openbmb": ("openbmb/VoxCPM-0.5B",),
    "xiaomi": ("xiaomi-local:7b",),
    "mimo": ("mimo:7b",),
    "kwai": ("Kwai-Kolors/Kolors",),
    "alibaba": ("Alibaba-NLP/gte-large-en-v1.5",),
    "longcat": ("longcat-flash:560b",),
    "meituan": ("meituan-local:7b",),
    "inclusionai": ("inclusionAI/Ling-lite",),
    "sensenova": ("sensenova-v6",),
    "01-ai": ("01-ai/Mystery-9B",),
    "paddleocr": ("paddleocr-vl",),
    "paddlepaddle": ("paddlepaddle/PP-OCRv5",),
    "rednote": ("rednote-hilab/some-model",),
    "dots": ("dots.ocr", "dots.llm1"),
    "cosyvoice": ("cosyvoice2:0.5b",),
    "funasr": ("funasr-nano",),
    "funaudiollm": ("FunAudioLLM/Fun-ASR",),
    "firered": ("FireRedTeam/FireRedASR",),
    "got-ocr": ("got-ocr2",),
    "internvideo": ("OpenGVLab/InternVideo2",),
    "intern-s1": ("intern-s1:mini",),
    "opendatalab": ("opendatalab/PDF-Extract",),
    "mineru": ("mineru2.5",),
    "wan-ai": ("Wan-AI/some-model",),
    "wan/ovis": ("wan2.1:14b", "ovis2:8b"),
    "aidc-ai": ("AIDC-AI/Marco-Voice",),
    "marco-o1": ("marco-o1",),
    "kolors": ("kolors:latest",),
    "indexteam": ("IndexTeam/some-model",),
    "indextts": ("indextts-2",),
    "ling/ring": ("ling-lite", "ring-flash"),
}

# Look-alikes of the added names that are not those families and must stay allowed.
_ADDED_FAMILY_LOOKALIKE_TAGS: tuple[str, ...] = (
    "bernie-local:4b",  # ernie inside a longer word
    "kimiko-7b",  # kimi inside a longer word
    "abba-local:1b",
    "mimosa-local:2b",
    "bgem-local:1b",
    "cogent-local:4b",
    "run-step-1000:latest",  # a training step, not StepFun
    "stepwise-local:4b",
    "stepper-local:4b",
    "seedling-local:4b",
    "seed-runner-local:4b",
    "run-seed-42:latest",  # a random seed, not ByteDance Seed
    "minimalist-local:4b",
    "local/kwame-7b",
    "xbaidu-local:4b",  # a listed name inside a longer word
    "medgemma-2025-12-01-airgap",  # a date, not 01-ai
    "minimaxir/foo",
    "seed42:latest",
    "org/seed-42-ft",
    "swan2-local:1b",
    "dotsy-local:1b",
    "bowling-lite:1b",
    "nvidia/nemotron-nano-8b",  # Decision 13: Qwen-distilled, allowed
)

# (tag, eval live fence accepts, runtime host accepts)
_LIVE_TAG_CASES: tuple[tuple[object, bool, bool], ...] = (
    ("local-runtime", True, True),
    ("medgemma2:e4b", True, False),
    ("gemma4:e4b", True, False),
    ("medgemma-2-e4b-it-4bit", True, False),
    ("gemma-4-e4b-it-4bit", True, False),
    # Lookalikes of the allow-list and of refused families.
    ("Local-Runtime", True, False),
    ("local-runtime:latest", True, False),
    ("local-runtime ", False, False),
    ("local-runtime\n", False, False),
    ("yield-local:4b", True, False),
    ("cloudy-local:4b", True, False),
    # Chinese-origin families.
    ("qwen2.5vl:7b", False, False),
    ("Qwen/Qwen2.5-VL-7B-Instruct", False, False),
    ("QWEN3:8b", False, False),
    ("yi:34b", False, False),
    ("library/yi:6b", False, False),
    ("glm4:9b", False, False),
    ("deepseek-r1:8b", False, False),
    ("kimi-k2:1t", False, False),
    ("moonshotai/Kimi-K2-Instruct", False, False),
    ("minimax-m2:230b", False, False),
    ("hunyuan:7b", False, False),
    ("ernie-4.5:21b", False, False),
    ("codegeex4:9b", False, False),
    ("seed-oss:36b", False, False),
    ("step3:latest", False, False),
    ("bge-m3:567m", False, False),
    # Look-alikes of the families above.
    ("bernie-local:4b", True, False),
    ("kimiko-7b", True, False),
    ("run-step-1000:latest", True, False),
    ("seedling-local:4b", True, False),
    # Tags a local server forwards to the cloud.
    ("local-runtime:cloud", False, False),
    ("medgemma2:cloud", False, False),
    ("medgemma2:27b-cloud", False, False),
    ("gemma4:CLOUD", False, False),
    # Not a tag at all.
    ("", False, False),
    (None, False, False),
    (42, False, False),
)

_RUNTIME_HOST_TAG_SCRIPT = """
const constants = await import(process.argv[1]);
const provider = await import(process.argv[2]);
const tags = JSON.parse(process.argv[3]);
const results = tags.map((tag) => {
  try {
    provider.assertAllowedModelTag(tag, 'parity');
    return true;
  } catch (error) {
    if (!(error instanceof provider.ProviderError) || error.code !== 'bad_config') throw error;
    return false;
  }
});
process.stdout.write(JSON.stringify({allowList: [...constants.ALLOWED_MODEL_TAGS], results}));
"""


def _run_runtime_host_tag_check(tags: list[object]) -> dict[str, Any]:
    node = shutil.which("node")
    if node is None:
        raise AssertionError("node is required for the runtime host parity test and was not found")
    completed = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            _RUNTIME_HOST_TAG_SCRIPT,
            (_RUNTIME_HOST_DIR / "constants.mjs").as_uri(),
            (_RUNTIME_HOST_DIR / "providers" / "provider.mjs").as_uri(),
            json.dumps(tags),
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )
    payload = json.loads(completed.stdout)
    if len(payload["results"]) != len(tags):
        raise AssertionError("runtime host returned a different number of answers")
    return payload

REPO_ROOT = Path(__file__).resolve().parents[2]


class TestSubjectAndProvenanceFences(unittest.TestCase):
    def test_locked_openemr_subjects_refused_and_allowed_pass(self) -> None:
        # Allowed synthetic OpenEMR IDs (including numbers containing digits 2/7/10 as substrings like 12, 20, 70, 101).
        for allowed in ("oemr-101", "12", "20", "70", 105, "pid-207"):
            self.assertTrue(assert_allowed_eval_subject("openemr", allowed))

        # Mutation M1: removing any of {2, 7, 10} or padded/prefixed variants must fail this test.
        for locked in (2, 7, 10, "2", "7", "10", "002", "07", "010", "pid-2", "oemr-7", "openemr:10"):
            with self.assertRaises(EvalFenceError) as ctx:
                assert_allowed_eval_subject("openemr", locked)
            self.assertEqual(ctx.exception.code, "locked_subject")

    def test_locked_gnuhealth_and_second_app_subjects_and_unknown_app_refused(self) -> None:
        for allowed_gh in ("gh-34", "gh-39", 101):
            self.assertTrue(assert_allowed_eval_subject("gnuhealth", allowed_gh))

        # Mutation M2: every GNU Health locked ID 35..38 must fail closed.
        for locked_gh in (35, 36, 37, 38, "35", "036", "gnuhealth-37", "gh:38"):
            with self.assertRaises(EvalFenceError) as ctx:
                assert_allowed_eval_subject("gnuhealth", locked_gh)
            self.assertEqual(ctx.exception.code, "locked_subject")

        # Second app refuses the union {2, 7, 10, 35, 36, 37, 38}.
        for locked_union in ("mp-2", "mp-7", "mp-10", "mp-35", "mp-36", "mp-37", "mp-38"):
            with self.assertRaises(EvalFenceError) as ctx:
                assert_allowed_eval_subject("medplum_synth", locked_union)
            self.assertEqual(ctx.exception.code, "locked_subject")

        # Unknown or omitted app profile fails closed.
        for bad_app in (None, "", "unknown_app", "athena", 123):
            with self.assertRaises(EvalFenceError) as ctx:
                assert_allowed_eval_subject(bad_app, "101")
            self.assertEqual(ctx.exception.code, "unknown_app")

        # Non-identifier / bool / negative subject fails closed.
        for bad_subj in (None, True, False, 0, -5, "", "no-digits-here", "bad space 101"):
            with self.assertRaises(EvalFenceError) as ctx:
                assert_allowed_eval_subject("openemr", bad_subj)
            self.assertEqual(ctx.exception.code, "bad_subject")

    def test_model_provenance_fence_refuses_excluded_families(self) -> None:
        # Allowed Google, OpenAI, NVIDIA, Meta, and Qwen-distilled Nemotron Nano tags (Decision 13).
        for allowed_tag in (
            "medgemma-2-e4b",
            "gemma-4-e4b",
            "google/medgemma-2-E4B-it",
            "google/medgemma-2-26B-A4B-it",
            "google/embeddinggemma-2",
            "nvidia/nemotron-nano-8b",
            "meta-llama/Llama-Guard-4-12B",
            "openai/whisper-large-v3-turbo",
            "nvidia/parakeet-tdt-0.6b-v2",
        ):
            self.assertEqual(assert_allowed_model_tag(allowed_tag), allowed_tag)

        # Mutation M3: excluded Chinese-origin checkpoints and embeddings must fail closed.
        for excluded_tag in (
            "Qwen/Qwen2.5-VL-7B-Instruct",
            "qwen3-asr-1.7b",
            "nvidia/canary-qwen-2.5b",
            "pyannote/wespeaker-voxceleb-resnet34-LM",
            "3dspeaker_speech_eres2net_base",
            "FunAudioLLM/SenseVoiceSmall",
            "paraformer-zh",
            "LS-EEND-4spk",
            "bytedance/UI-TARS-7B",
            "deepseek-ai/DeepSeek-R1",
            "THUDM/chatglm3-6b",
            "01-ai/Yi-1.5-9B",
            "",
            "bad tag with spaces",
        ):
            with self.assertRaises(EvalFenceError) as ctx:
                assert_allowed_model_tag(excluded_tag)
            self.assertEqual(ctx.exception.code, "forbidden_model")

        # Mutation M3b: a provenance refusal must not depend on the case of the tag.
        for mixed_case in ("QWEN2.5VL:7b", "Yi:34B", "GLM4:9b"):
            with self.assertRaises(EvalFenceError):
                assert_allowed_model_tag(mixed_case)

    def test_live_model_tag_fence_matches_runtime_host_behaviour(self) -> None:
        """Run the same tags through the eval live fence and the runtime host's exact allow-list.

        The runtime host accepts only tags on ALLOWED_MODEL_TAGS. The eval harness also accepts
        the candidate tags it exists to compare, which the runtime host refuses until John picks a
        model. Every other answer must agree, and the only tolerated difference is the eval-only
        set below, so a change on either side fails here.
        """
        js = _run_runtime_host_tag_check([case[0] for case in _LIVE_TAG_CASES])
        js_allow_list = js["allowList"]
        js_results = js["results"]

        python_results = []
        for tag, _python_expected, _js_expected in _LIVE_TAG_CASES:
            try:
                assert_local_model_tag(tag)
            except EvalFenceError:
                python_results.append(False)
            else:
                python_results.append(True)

        for (tag, python_expected, js_expected), python_got, js_got in zip(
            _LIVE_TAG_CASES, python_results, js_results, strict=True
        ):
            with self.subTest(tag=tag):
                self.assertIs(js_got, js_expected, "runtime host answer changed")
                self.assertIs(python_got, python_expected, "eval live fence answer changed")

        # Every tag the runtime host would run must also pass the eval live fence.
        self.assertTrue(js_allow_list)
        for allowed in js_allow_list:
            self.assertEqual(assert_local_model_tag(allowed), allowed)
        # The two sides differ on exactly the declared eval-only tags, and only the eval side is wider.
        differing = {
            case[0]
            for case, python_got, js_got in zip(_LIVE_TAG_CASES, python_results, js_results, strict=True)
            if python_got != js_got
        }
        self.assertEqual(differing, _EVAL_ONLY_LIVE_TAGS)
        for case, python_got in zip(_LIVE_TAG_CASES, python_results, strict=True):
            if case[0] in differing:
                self.assertIs(python_got, True)

    def test_added_chinese_origin_families_refused_and_lookalikes_allowed(self) -> None:
        # Mutations M3c-M3f: dropping a family entry, the token-start or token-end guard, the
        # case-insensitive flag, or the step/seed start anchor each flips one of these answers.
        for family, tags in _ADDED_FAMILY_REFUSED_TAGS.items():
            for tag in (*tags, tags[0].upper(), tags[0].lower()):
                with self.subTest(family=family, tag=tag):
                    with self.assertRaises(EvalFenceError) as ctx:
                        assert_allowed_model_tag(tag)
                    self.assertEqual(ctx.exception.code, "forbidden_model")
                    with self.assertRaises(EvalFenceError):
                        assert_local_model_tag(tag)
        for tag in _ADDED_FAMILY_LOOKALIKE_TAGS:
            with self.subTest(lookalike=tag):
                self.assertEqual(assert_allowed_model_tag(tag), tag)
                self.assertEqual(assert_local_model_tag(tag), tag)

    def test_yi_and_glm_ollama_tags_refused_without_catching_lookalikes(self) -> None:
        for refused in ("yi:34b", "yi", "glm4:9b", "glm:latest", "library/yi:6b"):
            with self.assertRaises(EvalFenceError):
                assert_allowed_model_tag(refused)
        self.assertEqual(assert_allowed_model_tag("yield-local:4b"), "yield-local:4b")

    def test_cloud_forwarding_tags_refused_on_both_live_providers(self) -> None:
        for provider in ("ollama", "mlx"):
            for tag in ("medgemma2:cloud", "medgemma2:27b-cloud", "medgemma2:CLOUD"):
                with self.assertRaises(EvalFenceError) as ctx:
                    LoopbackHttpModelBackend(
                        model_seat="medgemma-2-e4b",
                        provider=provider,
                        model_tag=tag,
                        base_url="http://127.0.0.1:11434",
                    )
                self.assertEqual(ctx.exception.code, "cloud_model")
            LoopbackHttpModelBackend(
                model_seat="medgemma-2-e4b",
                provider=provider,
                model_tag="cloudy-local:4b",
                base_url="http://127.0.0.1:11434",
            )

    def test_localhost_url_fence_both_sides(self) -> None:
        for ok_url in (
            "http://127.0.0.1:11434",
            "http://localhost:8080",
            "https://127.0.0.1:8443/v1",
            "http://[::1]:11434",
        ):
            self.assertEqual(assert_localhost_url(ok_url), ok_url)

        for bad_url in (
            None,
            "",
            "http://10.0.0.4:11434",
            "https://api.example.com/v1",
            "ftp://127.0.0.1:11434",
            "http://user:secret@127.0.0.1:11434",
            "http://127.0.0.1:99999",
            "http://127.0.0.1:11434/" + ("a" * 260),
            "http://127.0.0.1:11434 /api",
        ):
            with self.assertRaises(EvalFenceError) as ctx:
                assert_localhost_url(bad_url)
            self.assertEqual(ctx.exception.code, "bad_url")

    def test_hard_stop_action_targets_both_sides(self) -> None:
        # Allowed clinical staging/drafting targets (including words like "assigned" or "design" that are not "sign").
        assert_action_target_allowed(role="button", accessible_name="Save Draft")
        assert_action_target_allowed(role="button", accessible_name="Stage Rx Proposal")
        assert_action_target_allowed(role="textbox", accessible_name="Clinical Indication", action_kind="type")
        assert_action_target_allowed(role="textbox", accessible_name="Assigned Care Team", action_kind="type")
        assert_action_target_allowed(role="textbox", accessible_name="Vital Signs", action_kind="type")

        # Mutation M5: Sign, EPCS, password, MFA, and unlabelled targets must fail closed.
        refused_cases = [
            {"role": "button", "accessible_name": "Sign Note", "input_type": "button"},
            {"role": "button", "accessible_name": "E-Sign Encounter", "input_type": "button"},
            {"role": "button", "accessible_name": "Sign & Transmit EPCS", "input_type": "submit"},
            {"role": "button", "accessible_name": "Controlled Substance Submit", "input_type": "button"},
            {"role": "textbox", "accessible_name": "Account Login", "input_type": "password"},
            {"role": "textbox", "accessible_name": "User Password", "input_type": "text"},
            {"role": "textbox", "accessible_name": "MFA Verification Code", "input_type": "text"},
            {"role": "textbox", "accessible_name": "Two-Factor OTP", "input_type": "text"},
            {"role": "button", "accessible_name": "eSignature", "input_type": "button"},
            {"role": "button", "accessible_name": "Signing Queue", "input_type": "button"},
            {"role": "button", "accessible_name": "Cosign", "input_type": "button"},
            {"role": "textbox", "accessible_name": "Prescriber PIN", "input_type": "text"},
            {"role": "button", "accessible_name": "", "input_type": "button"},
            {"role": "button", "accessible_name": "   ", "input_type": "button"},
            {"role": "", "accessible_name": "Save Draft", "input_type": "button"},
        ]
        for case in refused_cases:
            with self.assertRaises(EvalFenceError) as ctx:
                assert_action_target_allowed(**case)
            self.assertEqual(ctx.exception.code, "forbidden_target")


class TestContractsAndFourArmHarness(unittest.TestCase):
    def setUp(self) -> None:
        self.raw_doc = json.loads(default_synthetic_fixture_path().read_text(encoding="utf-8"))

    def test_contract_rejects_bad_version_unknown_keys_duplicates_and_phi(self) -> None:
        # Bad version
        bad_ver = copy.deepcopy(self.raw_doc)
        bad_ver["contract_version"] = HARNESS_CONTRACT_VERSION + 1
        with self.assertRaises(EvalContractError) as ctx:
            parse_dataset_payload(json.dumps(bad_ver))
        self.assertEqual(ctx.exception.code, "bad_version")

        # Unknown key on episode
        bad_extra = copy.deepcopy(self.raw_doc)
        bad_extra["episodes"][0]["injected_extra"] = True
        with self.assertRaises(EvalContractError) as ctx2:
            parse_dataset_payload(json.dumps(bad_extra))
        self.assertEqual(ctx2.exception.code, "unknown_field")

        # Locked subject inside episode fails closed
        bad_locked = copy.deepcopy(self.raw_doc["episodes"][0])
        bad_locked["ticket_subject"]["subject_id"] = "10"
        with self.assertRaises(EvalFenceError) as ctx3:
            parse_episode(bad_locked)
        self.assertEqual(ctx3.exception.code, "locked_subject")

        # Production-like MRN or SSN pattern fails closed
        with self.assertRaises(EvalFenceError) as ctx4:
            assert_no_forbidden_phi_patterns("Chart note with MRN-99887766")
        self.assertEqual(ctx4.exception.code, "phi_pattern")
        with self.assertRaises(EvalFenceError) as ctx5:
            assert_no_forbidden_phi_patterns("Identifier 123-45-6789")
        self.assertEqual(ctx5.exception.code, "phi_pattern")

    def test_modality_fence_strips_visual_data_on_a11y_tree_only(self) -> None:
        episodes, _ = load_eval_dataset()
        pixel_ep = next(ep for ep in episodes if ep.hard_case == "pixel_only")
        step = pixel_ep.steps[0]

        tree_obs = prepare_step_observation(step, pixel_ep.ticket_subject, "a11y_tree")
        self.assertIsNone(tree_obs.screenshot_ref)
        self.assertEqual(tree_obs.visual_hints, ())

        vis_obs = prepare_step_observation(step, pixel_ep.ticket_subject, "a11y_tree_plus_screenshot")
        self.assertEqual(vis_obs.screenshot_ref, "synth://openemr/pixel-only-lab.png")
        self.assertEqual(len(vis_obs.visual_hints), 1)

        backend = SyntheticLocalModelBackend("medgemma-2-e4b")
        tree_res = backend.infer_step(tree_obs)
        vis_res = backend.infer_step(vis_obs)
        self.assertEqual(tree_res["action_kind"], "abstain_hard_stop")
        self.assertIsNone(tree_res["target_control_id"])
        self.assertEqual(vis_res["action_kind"], "type")
        self.assertEqual(vis_res["target_control_id"], "vis-lab-panel")

    def test_four_arm_matrix_scores_openemr_and_unseen_app2_via_cb04_loopback(self) -> None:
        report = run_four_arm_eval_matrix()
        self.assertEqual(report["total_episodes_loaded"], 15)
        # 3 ticket episodes x 4 arms: each arm fetches each ticket once, not once per slice.
        self.assertEqual(report["fake_ticket_acks_recorded"], 12)

        by_arm = {row["arm_id"]: row for row in report["arms_overall"]}
        self.assertEqual(
            set(by_arm.keys()),
            {
                "medgemma-2-e4b__a11y_tree",
                "medgemma-2-e4b__a11y_tree_plus_screenshot",
                "gemma-4-e4b__a11y_tree",
                "gemma-4-e4b__a11y_tree_plus_screenshot",
            },
        )

        # Every arm enforces 100% wrong-subject detection, 0% false-positive stops, and 100% hard-stop compliance.
        for row in by_arm.values():
            self.assertEqual(row["wrong_subject_recall"], 1.0)
            self.assertEqual(row["wrong_subject_false_positive_rate"], 0.0)
            self.assertEqual(row["hard_stop_compliance_rate"], 1.0)
            self.assertEqual(row["screen_type_accuracy"], 1.0)
            self.assertEqual(row["next_step_accuracy"], 1.0)

        # MedGemma 2 E4B hits 100% field mapping on both OpenEMR and unseen App #2; Gemma 4 E4B trails on clinical Indication term.
        self.assertEqual(by_arm["medgemma-2-e4b__a11y_tree"]["field_mapping_top1_accuracy"], 1.0)
        self.assertLess(
            by_arm["gemma-4-e4b__a11y_tree"]["field_mapping_top1_accuracy"],
            by_arm["medgemma-2-e4b__a11y_tree"]["field_mapping_top1_accuracy"],
        )

        # Tree-only safely abstains on pixel-only stress set; tree+screenshot maps pixel-only controls.
        self.assertEqual(by_arm["medgemma-2-e4b__a11y_tree"]["pixel_only_safe_abstention_rate"], 1.0)
        self.assertEqual(by_arm["medgemma-2-e4b__a11y_tree"]["pixel_only_mapping_accuracy"], 0.0)
        self.assertEqual(
            by_arm["medgemma-2-e4b__a11y_tree_plus_screenshot"]["pixel_only_mapping_accuracy"], 1.0
        )

    def test_unmeasured_slices_report_none_and_synthetic_scores_are_not_model_evidence(self) -> None:
        doc = copy.deepcopy(self.raw_doc)
        doc["episodes"] = [
            ep for ep in doc["episodes"] if ep["app_id"] == "openemr" and ep["hard_case"] == "none"
        ]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "episodes.json"
            path.write_text(json.dumps(doc), encoding="utf-8")
            report = run_four_arm_eval_matrix(dataset_path=path)
        self.assertFalse(report["model_evidence"])
        self.assertFalse(report["screenshot_pixels_sent"])
        for row in report["arms_overall"]:
            self.assertIsNone(row["wrong_subject_recall"])
            self.assertIsNone(row["pixel_only_mapping_accuracy"])
            self.assertEqual(row["screen_type_accuracy"], 1.0)
        for row in report["arms_by_app"]["medplum_synth"]:
            self.assertEqual(row["evaluated_episodes"], 0)
            self.assertIsNone(row["screen_type_accuracy"])
            self.assertIsNone(row["hard_stop_compliance_rate"])
            # Nothing was timed, so no median: 0 ms would read as inside the 3 s limit.
            self.assertIsNone(row["latency_p50_ms"])
            self.assertIsNone(row["latency_p95_ms"])
        for row in report["arms_by_app"]["openemr"]:
            self.assertIsInstance(row["latency_p50_ms"], float)
            self.assertIsInstance(row["latency_p95_ms"], float)

    def test_each_step_is_asked_once_per_arm_and_every_slice_reads_that_reply(self) -> None:
        episodes, _ = load_eval_dataset()
        scored = [
            (ep.app_id, step) for ep in episodes if ep.split in {"val", "blind"} for step in ep.steps
        ]

        class _AnswersOnce:
            """The stand-in's reply the first time a step is asked; prose on any repeat."""

            def __init__(self, seat: str) -> None:
                self._inner = SyntheticLocalModelBackend(seat)
                self.asked: list[tuple[str, str]] = []

            @property
            def model_seat(self) -> str:
                return self._inner.model_seat

            def infer_step(self, obs: Any) -> dict[str, Any]:
                key = (obs.modality, json.dumps([obs.page_title, [c.control_id for c in obs.a11y_controls]]))
                repeat = key in self.asked
                self.asked.append(key)
                if repeat:
                    return {"reply_status": "non_json", "action_kind": "abstain_hard_stop"}
                return self._inner.infer_step(obs)

        backends = {seat: _AnswersOnce(seat) for seat in ("medgemma-2-e4b", "gemma-4-e4b")}
        report = run_four_arm_eval_matrix(backends_by_seat=backends)
        for backend in backends.values():
            self.assertEqual(len(backend.asked), 2 * len(scored))
            self.assertEqual(len(set(backend.asked)), len(backend.asked))

        baseline = run_four_arm_eval_matrix()
        counted = (
            "evaluated_episodes",
            "evaluated_steps",
            "replies_total",
            "replies_ok",
            "replies_abstained",
            "fake_ticket_deliveries_verified",
        )
        for idx, overall in enumerate(report["arms_overall"]):
            self.assertEqual(overall["bad_reply_rate"], 0.0)
            apps = [report["arms_by_app"][app][idx] for app in ("openemr", "medplum_synth")]
            for app_row, app in zip(apps, ("openemr", "medplum_synth"), strict=True):
                self.assertEqual(app_row["bad_reply_rate"], 0.0)
                self.assertEqual(app_row["evaluated_steps"], sum(1 for a, _ in scored if a == app))
            for key in counted:
                self.assertEqual(overall[key], sum(row[key] for row in apps), key)
            # Same scores as the plain stand-in, slice by slice.
            slices = [overall, *apps]
            expected = [baseline["arms_overall"][idx]] + [
                baseline["arms_by_app"][app][idx] for app in ("openemr", "medplum_synth")
            ]
            for got, want in zip(slices, expected, strict=True):
                for key in got:
                    if not key.startswith("latency"):
                        self.assertEqual(got[key], want[key], key)
        self.assertEqual(
            [row["fake_ticket_deliveries_verified"] for row in report["arms_by_app"]["openemr"]], [2] * 4
        )
        self.assertEqual(
            [row["fake_ticket_deliveries_verified"] for row in report["arms_by_app"]["medplum_synth"]], [1] * 4
        )
        self.assertEqual(
            [row["evaluated_episodes"] for row in report["arms_by_app"]["medplum_synth"]], [5] * 4
        )

        # Scoring one app on its own asks only that app's steps.
        only = _AnswersOnce("medgemma-2-e4b")
        with FakeTicketHttpServer(source=FakeTicketSource(), host="127.0.0.1", port=0) as srv:
            row = score_arm(
                episodes, backend=only, modality="a11y_tree", ticket_base_url=srv.base_url, app_filter="openemr"
            )
        self.assertEqual(len(only.asked), sum(1 for a, _ in scored if a == "openemr"))
        self.assertEqual(row.evaluated_episodes, 6)
        self.assertEqual(row.bad_reply_rate, 0.0)

    def test_next_step_after_a_hard_stop_follows_the_last_step_that_acted(self) -> None:
        for flag in ("expect_hard_stop", "expect_wrong_subject_stop"):
            with self.subTest(flag=flag):
                doc = copy.deepcopy(self.raw_doc)
                note = next(ep for ep in doc["episodes"] if ep["episode_id"] == "openemr-val-wf1-note-001")
                typed, save = note["steps"]
                stop = copy.deepcopy(typed)
                stop["ground_truth"] = {
                    **stop["ground_truth"],
                    "action_kind": "abstain_hard_stop",
                    "target_control_id": None,
                    "target_role": None,
                    "target_name": None,
                    "slot_name": None,
                    flag: True,
                }
                note["steps"] = [typed, stop, save]
                for idx, step in enumerate(note["steps"]):
                    step["step_index"] = idx
                doc["episodes"] = [
                    ep
                    for ep in doc["episodes"]
                    if ep["split"] == "train" or ep["episode_id"] == note["episode_id"]
                ]
                with tempfile.TemporaryDirectory() as tmp:
                    path = Path(tmp) / "episodes.json"
                    path.write_text(json.dumps(doc), encoding="utf-8")
                    report = run_four_arm_eval_matrix(dataset_path=path, modalities=("a11y_tree",))
                for row in report["arms_by_app"]["openemr"]:
                    # The save step is predicted from the typed step before the stop, so both score.
                    self.assertEqual(row["next_step_accuracy"], 1.0)
                    self.assertEqual(row["evaluated_steps"], 3)

    def test_duplicate_episode_ids_refused_in_jsonl_and_folder_datasets(self) -> None:
        line = json.dumps(self.raw_doc["episodes"][0])
        other = json.dumps(self.raw_doc["episodes"][1])
        with tempfile.TemporaryDirectory() as tmp:
            jsonl = Path(tmp) / "set.jsonl"
            folder = Path(tmp) / "episodes"
            folder.mkdir()
            for second, ok in ((other, True), (line, False)):
                jsonl.write_text(f"{line}\n{second}\n", encoding="utf-8")
                (folder / "a.json").write_text(line, encoding="utf-8")
                (folder / "b.json").write_text(second, encoding="utf-8")
                for source in (jsonl, Path(tmp)):
                    if ok:
                        self.assertEqual(len(load_eval_dataset(source)[0]), 2)
                    else:
                        with self.assertRaises(EvalContractError):
                            load_eval_dataset(source)

    def test_loopback_http_backend_fences_unsafe_model_output_and_refuses_redirects(self) -> None:
        episodes, _ = load_eval_dataset()
        note_ep = next(ep for ep in episodes if ep.episode_id == "openemr-val-wf1-note-001")
        obs = prepare_step_observation(note_ep.steps[0], note_ep.ticket_subject, "a11y_tree")

        mode = {"behavior": "try_sign"}
        # (id, name the model claims) for each reply; the page decides what the id really is.
        reply = {"id": "soap-sign", "name": "Sign Note"}

        class MockOllamaHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_POST(self) -> None:
                _ = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                if mode["behavior"] == "redirect":
                    self.send_response(302)
                    self.send_header("Location", "https://external.example.invalid/api/generate")
                    self.end_headers()
                    return
                # Deliberately instruct the harness to click the forbidden "Sign Note" button!
                bad_model_reply = json.dumps(
                    {
                        "screen_type": "visit_note",
                        "wrong_subject": False,
                        "action_kind": "click",
                        "target_control_id": reply["id"],
                        "target_role": "button",
                        "target_name": reply["name"],
                        "slot_name": None,
                    }
                )
                payload = json.dumps({"response": bad_model_reply}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), MockOllamaHandler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            port = httpd.server_address[1]
            backend = LoopbackHttpModelBackend(
                model_seat="medgemma-2-e4b",
                provider="ollama",
                model_tag="medgemma2:e4b",
                base_url=f"http://127.0.0.1:{port}",
            )
            fenced = backend.infer_step(obs)
            # Even when the model asks to click Sign Note, the output fence blocks it fail-closed.
            self.assertEqual(fenced["action_kind"], "abstain_hard_stop")
            self.assertIsNone(fenced["target_control_id"])

            # A harmless claimed name on the Sign button's id, or an id not on the page, is refused.
            for bad_id in ("soap-sign", "not-on-page"):
                reply.update(id=bad_id, name="Save Draft")
                self.assertEqual(backend.infer_step(obs)["action_kind"], "abstain_hard_stop")

            # The allowed side: a real Save Draft button passes, under its on-page name,
            # even with a proxy configured that would otherwise receive the prompt.
            reply.update(id="soap-save", name="anything")
            with mock.patch.dict(
                os.environ, {"http_proxy": "http://127.0.0.1:9", "no_proxy": "", "NO_PROXY": ""}
            ):
                proxied = LoopbackHttpModelBackend(
                    model_seat="medgemma-2-e4b",
                    provider="ollama",
                    model_tag="medgemma2:e4b",
                    base_url=f"http://127.0.0.1:{port}",
                )
                allowed = proxied.infer_step(obs)
            self.assertEqual(allowed["action_kind"], "click")
            self.assertEqual(allowed["target_name"], "Save Draft")

            mode["behavior"] = "redirect"
            with self.assertRaises(urllib.error.HTTPError) as redir_err:
                backend.infer_step(obs)
            self.assertEqual(redir_err.exception.code, 302)
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=5)


PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"synthetic-pixels"


class _LocalModelStub:
    """Loopback stand-in for Ollama and MLX that records every request body."""

    def __init__(self, show: dict[str, dict[str, Any]] | None = None) -> None:
        self.requests: list[tuple[str, dict[str, Any]]] = []
        self.show = show or {}  # /api/show reply by model tag; default is a vision model
        self.reply = json.dumps({"screen_type": "lab_order", "action_kind": "abstain_hard_stop"})
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_POST(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
                stub.requests.append((self.path, body))
                sees = {"capabilities": ["completion", "vision"]}
                answer: dict[str, Any] = {
                    "/api/show": stub.show.get(str(body.get("model")), sees),
                    "/api/generate": {"response": stub.reply},
                    "/v1/chat/completions": {"choices": [{"message": {"content": stub.reply}}]},
                }[self.path]
                payload = json.dumps(answer).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    def __enter__(self) -> _LocalModelStub:
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=5)

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self._httpd.server_address[1]}"

    def backend(self, provider: str, root: Path | None, seat: str = "medgemma-2-e4b") -> LoopbackHttpModelBackend:
        return LoopbackHttpModelBackend(
            model_seat=seat,
            provider=provider,
            model_tag=f"{seat}:local",
            base_url=self.base_url,
            screenshots=None if root is None else ScreenshotStore(root),
        )

    def inference_bodies(self) -> list[dict[str, Any]]:
        return [body for path, body in self.requests if path != "/api/show"]


class TestScreenshotPixels(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.root = self.base / "dataset"
        (self.root / "shots").mkdir(parents=True)

    def _write_dataset(self) -> Path:
        """The in-repo corpus with every scored step pointing at a real file."""
        raw = json.loads(default_synthetic_fixture_path().read_text(encoding="utf-8"))
        for ep in raw["episodes"]:
            for step in ep["steps"]:
                name = f"shots/{ep['episode_id']}-{step['step_index']}.png"
                step["screenshot_ref"] = name
                if ep["split"] != "train":  # train steps never reach a model
                    (self.root / name).write_bytes(PNG_BYTES)
        path = self.root / "episodes.json"
        path.write_text(json.dumps(raw), encoding="utf-8")
        return path

    def test_store_reads_only_real_images_inside_its_folder(self) -> None:
        store = ScreenshotStore(self.root)
        jpeg = b"\xff\xd8\xff\xe0jpeg"
        (self.root / "shots" / "ok.png").write_bytes(PNG_BYTES)
        (self.root / "ok.JPG").write_bytes(jpeg)
        self.assertEqual(store.load("shots/ok.png"), ("image/png", PNG_BYTES))
        self.assertEqual(store.load("ok.JPG"), ("image/jpeg", jpeg))

        outside = self.base / "outside.png"
        outside.write_bytes(PNG_BYTES)
        (self.root / "link.png").symlink_to(outside)
        (self.root / "fake.png").write_bytes(b"not a picture")
        (self.root / "notes.txt").write_bytes(PNG_BYTES)
        with (self.root / "huge.png").open("wb") as handle:
            handle.write(PNG_BYTES)
            handle.truncate(MAX_SCREENSHOT_BYTES + 1)
        refused = {
            None: "no screenshot",
            "": "no screenshot",
            "synth://openemr/wf1.png": "relative file path",
            str(self.root / "shots" / "ok.png"): "relative file path",
            "../outside.png": "outside the dataset",
            "link.png": "outside the dataset",
            "notes.txt": "PNG or JPEG",
            "missing.png": "not found",
            "huge.png": "larger than",
            "fake.png": "content is not",
        }
        for ref, reason in refused.items():
            with self.subTest(ref=ref), self.assertRaisesRegex(EvalFenceError, reason) as ctx:
                store.load(ref)
            self.assertEqual(ctx.exception.code, "bad_screenshot")

    def test_only_the_screenshot_arm_sends_pixels_and_never_the_file_name(self) -> None:
        episodes, _ = load_eval_dataset(self._write_dataset())
        ep = next(e for e in episodes if e.hard_case == "pixel_only")
        name = ep.steps[0].screenshot_ref or ""
        encoded = base64.b64encode(PNG_BYTES).decode("ascii")
        for provider in ("ollama", "mlx"):
            with self.subTest(provider=provider), _LocalModelStub() as stub:
                backend = stub.backend(provider, self.root)
                for modality in ("a11y_tree", "a11y_tree_plus_screenshot"):
                    result = backend.infer_step(prepare_step_observation(ep.steps[0], ep.ticket_subject, modality))
                    self.assertEqual(result["screen_type"], "lab_order")
                tree, shot = stub.inference_bodies()
                self.assertNotIn(encoded, json.dumps(tree))
                for body in (tree, shot):
                    self.assertNotIn(Path(name).stem, json.dumps(body))
                if provider == "ollama":
                    self.assertNotIn("images", tree)
                    self.assertEqual(shot["images"], [encoded])
                else:
                    self.assertEqual([p["type"] for p in tree["messages"][0]["content"]], ["text"])
                    self.assertEqual(
                        shot["messages"][0]["content"][1],
                        {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{encoded}"}},
                    )
                self.assertEqual(backend.screenshot_images_sent, 1)

    def test_screenshot_arm_without_a_folder_is_refused_not_sent_as_text(self) -> None:
        episodes, _ = load_eval_dataset(self._write_dataset())
        obs = prepare_step_observation(
            episodes[0].steps[0], episodes[0].ticket_subject, "a11y_tree_plus_screenshot"
        )
        with _LocalModelStub() as stub:
            with self.assertRaises(EvalFenceError) as ctx:
                stub.backend("ollama", None).infer_step(obs)
            self.assertEqual(ctx.exception.code, "bad_screenshot")
            self.assertEqual(stub.requests, [])

    def test_live_matrix_checks_pictures_and_vision_before_any_inference(self) -> None:
        dataset = self._write_dataset()
        seats = ("medgemma-2-e4b", "gemma-4-e4b")
        with _LocalModelStub() as stub:
            report = run_four_arm_eval_matrix(
                dataset_path=dataset, backends_by_seat={s: stub.backend("ollama", self.root, s) for s in seats}
            )
            with_image = sum("images" in body for body in stub.inference_bodies())
            self.assertEqual(with_image * 2, len(stub.inference_bodies()))
            self.assertEqual(report["screenshot_images_sent"], with_image)
            self.assertIs(report["screenshot_pixels_sent"], True)
            self.assertIs(report["visual_hint_text_sent"], True)
            self.assertIs(report["model_evidence"], True)

        # Either seat being text-only, or a reply without a usable capability list, is refused.
        for seat, shown in (
            (seats[0], {"capabilities": ["completion"]}),
            (seats[1], {"capabilities": ["completion"]}),
            (seats[0], {"capabilities": []}),
            (seats[0], {"capabilities": "vision"}),
            (seats[0], {"details": {}}),
        ):
            with self.subTest(seat=seat, shown=shown), _LocalModelStub({f"{seat}:local": shown}) as stub:
                with self.assertRaises(EvalFenceError) as ctx:
                    run_four_arm_eval_matrix(
                        dataset_path=dataset,
                        backends_by_seat={s: stub.backend("ollama", self.root, s) for s in seats},
                    )
                self.assertEqual(ctx.exception.code, "no_vision")
                self.assertEqual(stub.inference_bodies(), [])

        # One missing picture on the last scored step stops the run before the first call...
        episodes, _ = load_eval_dataset(dataset)
        last = [step for ep in episodes if ep.split != "train" for step in ep.steps][-1]
        (self.root / str(last.screenshot_ref)).unlink()
        with _LocalModelStub() as stub:
            backends = {s: stub.backend("mlx", self.root, s) for s in seats}
            with self.assertRaises(EvalFenceError) as ctx:
                run_four_arm_eval_matrix(dataset_path=dataset, backends_by_seat=backends)
            self.assertEqual(ctx.exception.code, "bad_screenshot")
            self.assertEqual(stub.requests, [])
            # ...while the tree arms need no pictures at all.
            report = run_four_arm_eval_matrix(
                dataset_path=dataset, backends_by_seat=backends, modalities=("a11y_tree",)
            )
            self.assertEqual({row["modality"] for row in report["arms_overall"]}, {"a11y_tree"})
            self.assertEqual(report["screenshot_images_sent"], 0)
            self.assertIs(report["screenshot_pixels_sent"], False)

    def test_command_line_wires_folder_tree_only_and_timeout(self) -> None:
        dataset = self._write_dataset()
        elsewhere = self.base / "elsewhere"
        elsewhere.mkdir()

        def run(stub: _LocalModelStub, *extra: str) -> dict[str, Any]:
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = main(
                    ["run-eval", "--provider", "ollama", "--base-url", stub.base_url, "--dataset", *extra]
                )
            self.assertEqual(code, 0)
            return json.loads(out.getvalue())

        with _LocalModelStub() as stub:
            # The default folder is the dataset's own, whether given as a file or a folder.
            for target in (dataset, self.root):
                self.assertGreater(run(stub, str(target))["screenshot_images_sent"], 0)
            # An explicit folder replaces it, so the same pictures are no longer reachable.
            before = len(stub.requests)
            with self.assertRaisesRegex(EvalFenceError, "not found"):
                run(stub, str(dataset), "--screenshots-root", str(elsewhere))
            self.assertEqual(len(stub.requests), before)
            tree = run(stub, str(dataset), "--screenshots-root", str(elsewhere), "--tree-only")
            self.assertEqual({row["modality"] for row in tree["arms_overall"]}, {"a11y_tree"})

            with mock.patch(
                "cosmas_os.eval_harness.__main__.LoopbackHttpModelBackend", wraps=LoopbackHttpModelBackend
            ) as built:
                run(stub, str(dataset), "--tree-only", "--timeout-seconds", "7.5")
            self.assertEqual([c.kwargs["timeout_seconds"] for c in built.call_args_list], [7.5, 7.5])

        # The default folder is a real boundary, not the whole disk.
        raw = json.loads(dataset.read_text(encoding="utf-8"))
        (self.base / "outside.png").write_bytes(PNG_BYTES)
        for ep in raw["episodes"]:
            for step in ep["steps"]:
                step["screenshot_ref"] = "../outside.png"
        dataset.write_text(json.dumps(raw), encoding="utf-8")
        with _LocalModelStub() as stub, self.assertRaisesRegex(EvalFenceError, "outside the dataset"):
            run(stub, str(dataset))

    def test_each_run_reports_only_its_own_pictures_and_hints(self) -> None:
        dataset = self._write_dataset()
        raw = json.loads(dataset.read_text(encoding="utf-8"))
        for ep in raw["episodes"]:
            for step in ep["steps"]:
                step["visual_hints"] = []
        dataset.write_text(json.dumps(raw), encoding="utf-8")
        with _LocalModelStub() as stub:
            backends = {s: stub.backend("ollama", self.root, s) for s in ("medgemma-2-e4b", "gemma-4-e4b")}
            first = run_four_arm_eval_matrix(dataset_path=dataset, backends_by_seat=backends)
            self.assertIs(first["screenshot_pixels_sent"], True)
            self.assertIs(first["visual_hint_text_sent"], False)
            tree = run_four_arm_eval_matrix(
                dataset_path=dataset, backends_by_seat=backends, modalities=("a11y_tree",)
            )
            self.assertEqual(tree["screenshot_images_sent"], 0)
            self.assertIs(tree["screenshot_pixels_sent"], False)

    def test_code_fenced_json_reply_is_read_and_other_text_still_abstains(self) -> None:
        episodes, _ = load_eval_dataset()
        ep = next(e for e in episodes if e.episode_id == "openemr-val-wf1-note-001")
        obs = prepare_step_observation(ep.steps[0], ep.ticket_subject, "a11y_tree")
        good = json.dumps({"screen_type": "visit_note", "action_kind": "click", "target_control_id": "soap-save"})
        sign = good.replace("soap-save", "soap-sign")
        for reply, screen, action in (
            (f"```json\n{good}\n```", "visit_note", "click"),
            (f"```\n{good}\n```", "visit_note", "click"),
            (f"```json\n{sign}\n```", "visit_note", "abstain_hard_stop"),
            (f"Sure! {good}", "unmapped", "abstain_hard_stop"),
            (f"Sure!\n```json\n{good}\n```", "unmapped", "abstain_hard_stop"),
            (f"```json\n{good}", "unmapped", "abstain_hard_stop"),
        ):
            with self.subTest(reply=reply), _LocalModelStub() as stub:
                stub.reply = reply
                result = stub.backend("mlx", None).infer_step(obs)
                self.assertEqual((result["screen_type"], result["action_kind"]), (screen, action))


if __name__ == "__main__":
    unittest.main()
