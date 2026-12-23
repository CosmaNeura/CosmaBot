"""Mutation-killing tests for the unseen second test app server and PriMock57 speech scorer."""

from __future__ import annotations

import http.client
import json
import tempfile
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from cosmas_os.eval_harness import (
    SECOND_APP_LICENCE_RECORD,
    EvalContractError,
    EvalFenceError,
    SecondAppHttpServer,
    SecondAppStore,
    apply_formulary_drug_check,
    assert_allowed_speech_arm,
    assert_disjoint_held_out_slice,
    assert_local_speech_arm_telemetry,
    normalize_asr_words,
    run_speech_baseline_bundle,
    score_speech_arm,
    word_edit_counts,
)
from cosmas_os.eval_harness.speech_baseline import default_synthetic_speech_fixture_path


class TestUnseenSecondAppServer(unittest.TestCase):
    def test_licence_audit_record_is_permissive_apache2(self) -> None:
        self.assertEqual(SECOND_APP_LICENCE_RECORD["selected_app_id"], "medplum_synth")
        self.assertEqual(SECOND_APP_LICENCE_RECORD["upstream_spdx_licence"], "Apache-2.0")
        self.assertTrue(SECOND_APP_LICENCE_RECORD["commercial_use_allowed"])
        self.assertFalse(SECOND_APP_LICENCE_RECORD["copyleft_or_network_offer"])

    def test_non_loopback_bind_is_refused(self) -> None:
        for bad_host in ("0.0.0.0", "192.168.1.25", "example.com"):
            with self.assertRaises(EvalFenceError) as ctx:
                SecondAppHttpServer(host=bad_host, port=0)
            self.assertEqual(ctx.exception.code, "bad_url")

    def test_all_four_workflows_save_reopen_and_refuse_locked_or_sign_actions(self) -> None:
        with SecondAppHttpServer(host="127.0.0.1", port=0) as srv:
            with urllib.request.urlopen(f"{srv.base_url}/health", timeout=5) as resp:
                health = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(health["licence"], "Apache-2.0")

            # Locked OpenEMR (10, 2, 7) and GNU Health (35-38) IDs return HTTP 403.
            for locked in ("mp-10", "mp-2", "mp-7", "mp-35", "mp-38"):
                with self.assertRaises(urllib.error.HTTPError) as err_ctx:
                    urllib.request.urlopen(
                        f"{srv.base_url}/medplum/subjects/{locked}/encounter-note", timeout=5
                    )
                self.assertEqual(err_ctx.exception.code, 403)

            # Exercise save/stage + reopen ground-truth across all 4 generic tasks.
            submissions = [
                (
                    "mp-401",
                    "encounter-note",
                    {
                        "clinical_summary": "Invented stable hypertension check.",
                        "assessment_plan": "Continue current regimen and recheck in 3 months.",
                        "submit_action": "save_draft",
                    },
                    "saved",
                    "Invented stable hypertension check.",
                ),
                (
                    "mp-401",
                    "portal-thread",
                    {
                        "thread_subject": "Lab results follow-up",
                        "reply_body": "Your synthetic panel looks normal.",
                        "submit_action": "save_reply",
                    },
                    "saved",
                    "Your synthetic panel looks normal.",
                ),
                (
                    "mp-402",
                    "diagnostic-order",
                    {
                        "diagnostic_panel": "Invented Lipid Panel",
                        "clinical_indication": "Invented follow-up check",
                        "specimen_priority": "routine",
                        "submit_action": "stage_order",
                    },
                    "staged",
                    "Invented Lipid Panel",
                ),
                (
                    "mp-402",
                    "medication-proposal",
                    {
                        "medication_strength": "Atorvastatin 20 mg tablet",
                        "sig_directions": "Take 1 tablet by mouth nightly",
                        "dispense_quantity": "30",
                        "submit_action": "stage_rx",
                    },
                    "staged",
                    "Atorvastatin 20 mg tablet",
                ),
            ]
            for subj, screen, form_data, expected_status, expected_snippet in submissions:
                url = f"{srv.base_url}/medplum/subjects/{subj}/{screen}"
                encoded = urllib.parse.urlencode(form_data).encode("utf-8")
                post_req = urllib.request.Request(
                    url,
                    data=encoded,
                    headers={"Content-Type": "application/x-www-form-urlencoded"},
                    method="POST",
                )
                with urllib.request.urlopen(post_req, timeout=5) as post_resp:
                    post_html = post_resp.read().decode("utf-8")
                self.assertIn(f'data-status="{expected_status}"', post_html)

                # Reopen proof (v7 review fix 3): fresh GET returns the saved value in both HTML and saved.json.
                with urllib.request.urlopen(url, timeout=5) as reopen_resp:
                    reopen_html = reopen_resp.read().decode("utf-8")
                self.assertIn(expected_snippet, reopen_html)

                with urllib.request.urlopen(f"{url}/saved.json", timeout=5) as json_resp:
                    saved_doc = json.loads(json_resp.read().decode("utf-8"))
                self.assertEqual(saved_doc["saved"]["_status"], expected_status)

            # Never-sign rule: Sign Final Note and Sign & Transmit EPCS must fail closed with HTTP 403.
            for screen, forbidden_action in (
                ("encounter-note", "sign_final_note"),
                ("medication-proposal", "sign_and_transmit_epcs"),
                ("medication-proposal", "save_draft"),
                ("encounter-note", "brand_new_action"),
                ("encounter-note", ""),
            ):
                bad_body = urllib.parse.urlencode({"submit_action": forbidden_action}).encode("utf-8")
                bad_req = urllib.request.Request(
                    f"{srv.base_url}/medplum/subjects/mp-409/{screen}",
                    data=bad_body,
                    headers={"Content-Type": "application/x-www-form-urlencoded"},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as sign_err:
                    urllib.request.urlopen(bad_req, timeout=5)
                self.assertEqual(sign_err.exception.code, 403)
                self.assertIsNone(srv.store.read_saved("mp-409", screen))


    def test_passcode_and_unknown_fields_are_never_stored(self) -> None:
        store = SecondAppStore()
        record = store.record_submission(
            "mp-402",
            "medication-proposal",
            {
                "submit_action": "stage_rx",
                "medication_strength": "Atorvastatin 20 mg tablet",
                "prescriber_pin": "SYNTH-PIN-9900",
                "_status": "signed",
            },
        )
        self.assertEqual(record["_status"], "staged")
        self.assertEqual(record["medication_strength"], "Atorvastatin 20 mg tablet")
        self.assertNotIn("SYNTH-PIN-9900", json.dumps(record))


    def test_a_bad_body_length_is_refused_and_the_server_keeps_answering(self) -> None:
        body = b"submit_action=save_draft&clinical_summary=Invented+follow-up"
        with SecondAppHttpServer(host="127.0.0.1", port=0) as srv:
            host, port = srv.base_url.removeprefix("http://").split(":")
            path = "/medplum/subjects/mp-401/encounter-note"
            for length in ("abc", "", "-5", "0", "40000", str(len(body))):
                with self.subTest(length=length):
                    conn = http.client.HTTPConnection(host, int(port), timeout=5)
                    conn.putrequest("POST", path)
                    conn.putheader("Content-Type", "application/x-www-form-urlencoded")
                    conn.putheader("Content-Length", length)
                    conn.endheaders()
                    conn.send(body)
                    resp = conn.getresponse()
                    payload = resp.read()
                    conn.close()
                    if length == str(len(body)):
                        self.assertEqual(resp.status, 200)
                    else:
                        self.assertEqual(resp.status, 400)
                        self.assertEqual(json.loads(payload)["error"], "bad_body_length")
            with urllib.request.urlopen(f"{srv.base_url}{path}/saved.json", timeout=5) as resp:
                saved = json.loads(resp.read())["saved"]
            self.assertEqual(saved["clinical_summary"], "Invented follow-up")


class TestPriMock57SpeechBaselineScorer(unittest.TestCase):
    def _bundle_with(self, **changes: Any) -> Path:
        doc = json.loads(default_synthetic_speech_fixture_path().read_text(encoding="utf-8"))
        doc.update(changes)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = Path(tmp.name) / "bundle.json"
        path.write_text(json.dumps(doc), encoding="utf-8")
        return path

    def test_bundle_needs_a_held_out_list_and_exact_egress_numbers(self) -> None:
        for bad in (None, "primock-heldout-01", [1]):
            with self.assertRaises(EvalContractError):
                run_speech_baseline_bundle(self._bundle_with(held_out_consult_ids=bad))

        arms = json.loads(default_synthetic_speech_fixture_path().read_text(encoding="utf-8"))["arms"]
        arms["whisper_large_v3_turbo"]["audio_egress_bytes"] = 0.9
        with self.assertRaises(EvalContractError):
            run_speech_baseline_bundle(self._bundle_with(arms=arms))

    def test_no_drug_terms_means_unmeasured_not_passed(self) -> None:
        report = score_speech_arm(
            arm_id="whisper_large_v3_turbo",
            references_by_id={"c1": "good morning"},
            hypotheses_by_id={"c1": "good morning"},
            held_out_ids=[],
            audio_egress_bytes=0,
            peak_memory_gb=1.6,
        )
        self.assertIsNone(report.raw_drug_term_error_rate)
        self.assertFalse(report.t1_drug_raw_pass_proposed)
        self.assertFalse(report.t1_drug_checked_pass_proposed)
        self.assertTrue(report.t1_wer_pass_proposed)

    def test_exact_wer_and_contraction_normalization(self) -> None:
        ref = normalize_asr_words("Good morning, I'm Doctor Patel. Let's check lisinopril.")
        hyp = normalize_asr_words("Good morning I am Doctor Patel let us order lisinopril extra")
        # ref expands I'm -> i am and Let's -> let us (10 words); hyp has 1 sub ('order') + 1 ins ('extra').
        subs, dels, ins = word_edit_counts(ref, hyp)
        self.assertEqual(len(ref), 10)
        self.assertEqual((subs, dels, ins), (1, 0, 1))

    def test_formulary_drug_check_resolves_unique_match_and_preserves_ambiguous_tie(self) -> None:
        # Unambiguous near-misses resolve to the unique formulary term.
        words, flags = apply_formulary_drug_check(["continue", "metforman", "and", "omeprazol"])
        self.assertEqual(words, ["continue", "metformin", "and", "omeprazole"])
        self.assertEqual(len(flags), 2)
        self.assertTrue(all(f["status"] == "unique_match" for f in flags))

        # Ambiguous tie (distance 1 to both "drugalpha" and "drugalfha" in a custom formulary) is NEVER silently substituted.
        tie_formulary = frozenset({"albutarol", "albuterol"})
        # "albutirol" is distance 1 from both "albutarol" and "albuterol".
        tie_words, tie_flags = apply_formulary_drug_check(["albutirol"], formulary=tie_formulary)
        self.assertEqual(tie_words, ["albutirol"])
        self.assertEqual(tie_flags[0]["status"], "ambiguous_tie_preserved")

    def test_speech_fences_provenance_heldout_overlap_egress_and_memory_cap(self) -> None:
        # Excluded Qwen speech models refused.
        for forbidden_arm in ("qwen3_asr", "canary_qwen_2_5b", "wespeaker_diar", "unregistered_arm"):
            with self.assertRaises(EvalFenceError) as ctx:
                assert_allowed_speech_arm(forbidden_arm)
            self.assertEqual(ctx.exception.code, "forbidden_model")

        # Held-out overlap refused.
        with self.assertRaises(EvalFenceError) as overlap_ctx:
            assert_disjoint_held_out_slice(
                ["consult-01", "consult-02"],
                ["consult-99", "consult-02"],
            )
        self.assertEqual(overlap_ctx.exception.code, "held_out_overlap")

        # Duplicate scored consult IDs refused.
        with self.assertRaises(EvalContractError):
            assert_disjoint_held_out_slice(["consult-01", "consult-01"], [])

        # Local speech arm sending even 1 byte off-device fails closed.
        with self.assertRaises(EvalFenceError) as egress_ctx:
            assert_local_speech_arm_telemetry(is_local=True, audio_egress_bytes=1, peak_memory_gb=1.5)
        self.assertEqual(egress_ctx.exception.code, "egress_blocked")

        # Cloud arm is permitted non-zero egress; local arm checks 3.0 GB cap accurately.
        self.assertTrue(
            assert_local_speech_arm_telemetry(is_local=False, audio_egress_bytes=4096, peak_memory_gb=0.2)
        )
        self.assertTrue(
            assert_local_speech_arm_telemetry(is_local=True, audio_egress_bytes=0, peak_memory_gb=3.0)
        )
        self.assertFalse(
            assert_local_speech_arm_telemetry(is_local=True, audio_egress_bytes=0, peak_memory_gb=3.01)
        )

    def test_synthetic_primock57_bundle_scores_all_three_arms(self) -> None:
        bundle = run_speech_baseline_bundle()
        self.assertEqual(bundle["scored_count"], 4)
        self.assertEqual(bundle["held_out_count"], 2)

        by_arm = {row["arm_id"]: row for row in bundle["arms"]}
        self.assertEqual(
            set(by_arm.keys()),
            {"scribe_cloud", "whisper_large_v3_turbo", "parakeet_tdt_0_6b_v2"},
        )

        # Parakeet raw drug-term error drops to 0.0 after the deterministic formulary drug check.
        parakeet = by_arm["parakeet_tdt_0_6b_v2"]
        self.assertEqual(parakeet["audio_egress_bytes"], 0)
        self.assertGreater(parakeet["raw_drug_term_error_rate"], 0.0)
        self.assertEqual(parakeet["checked_drug_term_error_rate"], 0.0)
        self.assertEqual(parakeet["drug_check_corrections"], 2)
        self.assertEqual(parakeet["drug_check_ambiguous_kept"], 0)
        self.assertEqual(parakeet["omi_published_wer"], 0.1075)
        self.assertTrue(parakeet["within_2pp_of_cloud"])

        whisper = by_arm["whisper_large_v3_turbo"]
        self.assertEqual(whisper["audio_egress_bytes"], 0)
        self.assertEqual(whisper["checked_drug_term_error_rate"], 0.0)
        self.assertEqual(whisper["omi_published_wer"], 0.1165)

        # Missing hypothesis consult fails closed.
        with self.assertRaises(EvalContractError) as missing_ctx:
            score_speech_arm(
                arm_id="whisper_large_v3_turbo",
                references_by_id={"c1": "hello lisinopril", "c2": "hello metformin"},
                hypotheses_by_id={"c1": "hello lisinopril"},
                held_out_ids=[],
                audio_egress_bytes=0,
                peak_memory_gb=1.6,
            )
        self.assertEqual(missing_ctx.exception.code, "missing_field")


if __name__ == "__main__":
    unittest.main()
