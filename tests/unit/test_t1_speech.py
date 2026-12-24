import contextlib
import json
import socket
import subprocess
import urllib.request
from dataclasses import replace
from pathlib import Path

import pytest

from cosmas_os.speech_t1.pairing import Term, Vote, run_pairing
from cosmas_os.speech_t1.race import RUNTIMES, VADS, Measurement, choose_component
from cosmas_os.speech_t1.roles import LabeledTurn, Proposal, Turn, label_roles, score_roles
from cosmas_os.speech_t1.scorecard import corpus_error, score_pairing, score_phone

FIXTURE = Path(__file__).resolve().parents[2] / "fixtures/synthetic/t1/visit.json"


@pytest.fixture
def visit():
    payload = json.loads(FIXTURE.read_text())
    return (
        tuple(Turn(**turn) for turn in payload["turns"]),
        {key: Proposal(**value) for key, value in payload["proposals"].items()},
        payload,
    )


def test_text_only_roles_override_arrival_order(visit):
    turns, proposals, _ = visit
    labels = label_roles(turns, lambda text: proposals if text == turns else {})
    assert [label.role for label in labels] == ["patient", "clinician", "other"]
    assert [label.can_attribute_to_patient for label in labels] == [True, False, False]
    assert score_roles(labels, ["patient", "clinician", "other"]).correct_ms == 4000
    swapped = score_roles(labels, ["clinician", "patient", "other"])
    assert swapped.whole_visit_swap
    assert swapped.correct_ms == 1000
    overlap = replace(labels[0], role="unknown")
    with_overlap = score_roles((*labels, overlap), ["clinician", "patient", "other", "clinician"])
    assert with_overlap.whole_visit_swap and with_overlap.wrong_segments_flagged == 1
    assert score_roles([overlap], ["patient"]).wrong_segments_flagged == 0
    assert not score_roles(labels, ["patient", "clinician", "other"]).whole_visit_swap
    with pytest.raises(ValueError, match="every aligned turn"):
        score_roles(labels, ["patient"])


@pytest.mark.parametrize("confidence, expected", [(0.8, "patient"), (0.799, "unknown")])
def test_confidence_floor(visit, confidence, expected):
    turns, proposals, _ = visit
    proposals["S1"] = replace(proposals["S1"], patient=confidence)
    label = label_roles(turns, lambda _: proposals)[0]
    assert label.role == expected
    assert label.can_attribute_to_patient == (expected == "patient")
    assert label.speaker_unclear == (expected == "unknown")


def test_role_assignment_abstains_on_ties_and_absent_proposals(visit):
    turns, _, _ = visit
    tied = {key: Proposal(0.95, 0.95, 0) for key in ("S1", "S2")}
    assert [item.role for item in label_roles(turns, lambda _: tied)] == ["unknown"] * 3
    assert label_roles(turns[:1], lambda _: tied)[0].speaker_unclear
    with pytest.raises(ValueError, match="confidence"):
        label_roles(turns, lambda _: {"S1": Proposal(float("nan"), 0, 0)})


def test_overlap_and_fifth_speaker(visit):
    turns, proposals, _ = visit
    inputs = [
        replace(turns[0], end_ms=1001), turns[1], replace(turns[2], overlapping=True),
        Turn("S4", 4000, 5000, ""), Turn("S5", 5000, 6000, ""),
        Turn("S1", 6000, 7000, ""),
    ]
    proposals.update({key: Proposal(0, 0, 1) for key in ("S4", "S5")})
    labels = label_roles(inputs, lambda _: proposals)
    assert [item.role for item in labels] == ["unknown", "unknown", "unknown", "other", "unknown", "patient"]
    with pytest.raises(ValueError, match="interval"):
        label_roles([replace(turns[0], end_ms=0)], lambda _: proposals)


class FakeRecognizers:
    def __init__(self, payload):
        self.payload = payload
        self.regions = []

    def parakeet(self, audio, *, phrases):
        assert audio == b"synthetic stand-in"
        self.phrases = phrases
        return dict(enumerate(self.payload["boosted" if phrases else "parakeet"], 1))

    def medasr(self, audio, *, six_gram):
        assert audio == b"synthetic stand-in" and six_gram
        return " | ".join(self.payload["medasr"])

    def medasr_region(self, audio, start_ms, end_ms, *, six_gram):
        assert audio == b"synthetic stand-in" and six_gram
        self.regions.append((start_ms, end_ms))
        return self.payload["medasr"][1]


@pytest.mark.parametrize(
    "votes,valid_name,verifier,expected",
    [
        ((2, 2, 0), True, True, "medasr"),
        ((2, 0, 0), True, True, "unsure"),
        ((1, 1, 1), True, True, "unsure"),
        ((2, 2, 2), False, True, "unsure"),
        ((2, 2, 2), True, False, "unsure"),
    ],
)
def test_pairing_votes_are_cited_verified_and_preliminary(visit, votes, valid_name, verifier, expected):
    turns, proposals, payload = visit
    recognizers = FakeRecognizers(payload)
    payload["boosted"] = list(payload["parakeet"])
    sampled = iter(votes)

    def reconcile(diff, chart):
        assert diff.line == 2 and chart == ("metformin",)
        return Vote(next(sampled), diff.term_number, "medasr")

    arms = run_pairing(
        b"synthetic stand-in", label_roles(turns, lambda _: proposals), recognizers,
        [Term("metformin", "drug")], frozenset({"metformin"}) if valid_name else frozenset(),
        lambda text, _: dict(enumerate(text.split(" | "), 1)),
        reconcile, lambda diff, choice: verifier, ("metformin",),
    )
    assert recognizers.regions == [(1000, 3000)]
    assert all(arm.preliminary for arm in arms.values())
    assert arms["P1-regions"].findings == arms["P1-mix"].findings
    assert arms["P1-mix"].findings[0].disagreement.medasr_term == Term("metformin", "drug")
    assert arms["P2"].findings == arms["P1-mix"].findings
    assert arms["P2"].parakeet_lines == tuple(payload["boosted"])
    assert arms["P3"].parakeet_lines == tuple(payload["parakeet"])
    assert arms["P3"].findings[0].choice == expected
    assert arms["P1-regions"].evaluation_lines == tuple(payload["parakeet"])
    target = payload["medasr" if expected == "medasr" else "parakeet"]
    assert arms["P3"].evaluation_lines[1] == (
        "Did you bring metformin?" if expected == "medasr" else target[1]
    )



def test_reconcile_boosted_terms_individually_and_preserve_context(visit):
    turns, proposals, payload = visit
    payload["parakeet"][1] = "Consider 10 mg"
    payload["boosted"][1] = "Consider metformin 10 mg"
    payload["medasr"][1] = "Consider albuterol 20 mg"
    recognizers = FakeRecognizers(payload)

    def vote(diff, _):
        choice = "medasr" if diff.medasr_term == Term("20 mg", "dose") else "parakeet"
        return Vote(diff.line, diff.term_number, choice)

    arms = run_pairing(
        b"synthetic stand-in", label_roles(turns, lambda _: proposals), recognizers,
        [Term("metformin", "drug"), Term("albuterol", "drug"),
         Term("10 mg", "dose"), Term("20 mg", "dose")],
        frozenset({"metformin", "albuterol", "aspirin"}),
        lambda text, _: dict(enumerate(text.split(" | "), 1)), vote, lambda *_: True,
    )
    assert recognizers.phrases == ("ALBUTEROL", "ASPIRIN", "METFORMIN")
    assert arms["P3"].evaluation_lines[1] == "Consider metformin 20 mg"
    assert arms["P2"].evaluation_lines[1] == "Consider metformin 10 mg"

@pytest.mark.parametrize("dose, alternate", [
    ("0.5 mg", "0.5 mg"), ("0.5 mg", "10 mg"), (".5 mg", "10 mg"),
    ("1,5 mg", "10 mg"), ("2-5 mg", "2-10 mg"), ("5 mg/kg", "10 mg/kg"),
])
def test_reconcile_preserves_unrelated_decimal_and_punctuation(visit, dose, alternate):
    turns, proposals, payload = visit
    payload["boosted"][1] = f"Take aspirin {dose}."
    payload["medasr"][1] = f"Take metformin {alternate}."
    arms = run_pairing(
        b"synthetic stand-in", label_roles(turns, lambda _: proposals), FakeRecognizers(payload),
        [Term("metformin", "drug"), Term("aspirin", "drug"), Term("5 mg", "dose"), Term("10 mg", "dose")],
        frozenset({"metformin", "aspirin"}), lambda text, _: dict(enumerate(text.split(" | "), 1)),
        lambda diff, _: Vote(diff.line, diff.term_number, "medasr"), lambda *_: True,
    )
    expected = f"Take {'aspirin' if dose != alternate else 'metformin'} {dose}."
    assert arms["P3"].evaluation_lines[1] == expected
    assert arms["P3"].parakeet_lines[1] == f"Take aspirin {dose}."


def test_pairing_refuses_missing_aligned_evidence(visit):
    turns, _, payload = visit
    with pytest.raises(ValueError, match="every diarized line"):
        run_pairing(
            b"synthetic stand-in", [LabeledTurn(t, "unknown") for t in turns],
            FakeRecognizers(payload), [Term("metformin", "drug")], frozenset(),
            lambda *_: {2: "metformin"}, lambda *_: Vote(2, 1, "medasr"), lambda *_: True,
        )


def test_pairing_rejects_ambiguous_lexicon(visit):
    with pytest.raises(ValueError, match="unique"):
        run_pairing(
            b"", (), FakeRecognizers(visit[2]), [Term("A", "drug"), Term("a", "dose")], frozenset(),
            lambda *_: {}, lambda *_: Vote(1, 1, "medasr"), lambda *_: True,
        )


PHONE = {
    "first_text_s": 2, "cloud_first_text_s": 2, "note_ready_s_12min": 30, "cloud_note_ready_s_12min": 31,
    "primock55_wer": 0.125, "synthetic_wer": 0.12, "cloud_synthetic_wer": 0.10,
    "raw_drug_error": 0.16, "checked_drug_error": 0.12,
    "two_speaker_accuracy": 0.95, "three_speaker_accuracy": 0.90,
    "whole_visit_swaps": 0, "phone_peak_gb": 1.5, "app_kills_30min": 0, "locked_continues": 0,
    "battery_percent_30min": 8, "audio_egress_bytes": 0,
    "wrong_segments_flagged": 0.8, "two_speaker_flag_rate": 0.1, "family_other_rate": 0.8,
    "m5_peak_gb": 3, "m5_swap_growth_gb": 0,
}


@pytest.mark.parametrize("row, key, value", [
    (1, "first_text_s", 2.001), (1, "cloud_first_text_s", 1.999),
    (2, "note_ready_s_12min", 30.001), (2, "cloud_note_ready_s_12min", 30),
    (3, "primock55_wer", 0.126), (3, "synthetic_wer", 0.121),
    (4, "raw_drug_error", 0.161), (4, "checked_drug_error", 0.121),
    (5, "two_speaker_accuracy", 0.949), (5, "three_speaker_accuracy", 0.899),
    (6, "whole_visit_swaps", 1), (7, "wrong_segments_flagged", 0.799),
    (7, "two_speaker_flag_rate", 0.101), (7, "family_other_rate", 0.799),
    (8, "phone_peak_gb", 1.501), (8, "app_kills_30min", 1), (8, "locked_continues", 2),
    (8, "battery_percent_30min", 101), (9, "m5_peak_gb", 3.001), (9, "m5_swap_growth_gb", 0.001),
    (10, "audio_egress_bytes", 1),
])
def test_scorecard_boundary_and_missing(row, key, value):
    status, rows = score_phone(PHONE)
    assert status == "pass" and rows[row].status == "pass" and rows[row].proposed
    status, rows = score_phone({**PHONE, key: value})
    assert rows[row].status == "fail"
    assert status == ("pass" if row in (7, 9) else "fail")
    _, rows = score_phone({k: v for k, v in PHONE.items() if k != key})
    assert rows[row].status == "missing"


def test_row_12_and_injected_corpus_scorer():
    evidence = {
        "base_wer": 0.125, "arm_wer": 0.13, "base_term_error": 0.375, "arm_term_error": 0.25,
        "der": 0.1, "der_collar_s": 0, "word_attribution_error": 0.1, "role_error": 0.01,
        "arrival_order_role_error": 0.9,
    }
    assert score_pairing(evidence).status == "pass"
    assert score_pairing({**evidence, "arm_wer": 0.1301}).status == "fail"
    assert score_pairing({**evidence, "arm_term_error": 0.2501}).status == "fail"
    assert score_pairing({**evidence, "base_term_error": 0, "arm_term_error": 0}).status == "fail"
    assert score_pairing({**evidence, "base_term_error": 0.15, "arm_term_error": 0.10}).status == "pass"
    assert score_pairing({}).status == "missing"
    assert score_pairing(evidence, unchanged_words=True).status == "fail"
    same = {**evidence, "arm_wer": evidence["base_wer"], "arm_term_error": evidence["base_term_error"]}
    assert score_pairing(same, unchanged_words=True).status == "reported"
    assert score_pairing({**same, "arm_wer": 0.13}, unchanged_words=True).status == "fail"
    assert score_pairing({**same, "arm_term_error": 0.30}, unchanged_words=True).status == "fail"
    assert score_phone({})[0] == "missing"
    with pytest.raises(ValueError, match="finite"):
        score_phone({"first_text_s": float("nan")})

    def edit_counts(ref, hyp):
        assert (ref, hyp) == (["hello", "hello"], ["hi"])
        return 1, 1, 0

    assert corpus_error([("hello hello", "hi")], str.split, edit_counts) == 1
    assert corpus_error([], str.split, edit_counts) is None


BASE = Measurement(0.1, 0.1, 0.1, 1, 10, 1.5)


@pytest.mark.parametrize("changes, winner", [
    ({"wer": 0.095}, "silero"),
    ({"wer": 0.0951}, "webrtc"),
    ({"missed_speech": 0.08}, "silero"),
    ({"missed_speech": 0.0801}, "webrtc"),
    ({"first_text_s": 0.8}, "silero"),
    ({"first_text_s": 0.8, "false_speech": 1.0}, "webrtc"),
    ({"first_text_s": 0.8, "false_speech": 0.100001}, "webrtc"),
    ({"first_text_s": 0.801}, "webrtc"),
    ({"note_ready_s": 8}, "silero"),
    ({"peak_gb": 1.2}, "silero"),
    ({"peak_gb": 1.501, "wer": 0.01}, "webrtc"),
    ({"wer": 0.01, "missed_speech": 0.121}, "webrtc"),
])
def test_component_race_flagged_margin(changes, winner):
    measures = dict.fromkeys(VADS, replace(BASE, wer=0.25))
    measures.update(webrtc=BASE, silero=replace(BASE, **changes))
    assert choose_component(VADS, measures, peak_cap_gb=1.5) == winner


def test_runtime_race_requires_control_and_complete_comparison():
    assert choose_component(RUNTIMES, {"sherpa-onnx": BASE}, peak_cap_gb=3) is None
    measures = {name: BASE for name in RUNTIMES}
    assert choose_component(RUNTIMES, measures, peak_cap_gb=3) == "fluidaudio-no-silero"
    measures["fluidaudio"] = replace(BASE, wer=0.01)
    assert choose_component(RUNTIMES, measures, peak_cap_gb=3) == "fluidaudio"
    with pytest.raises(ValueError, match="Unexpected"):
        choose_component(RUNTIMES, {**measures, "unknown": BASE}, peak_cap_gb=3)
    with pytest.raises(ValueError, match="finite"):
        choose_component(RUNTIMES, {**measures, "fluidaudio": replace(BASE, peak_gb=float("nan"))}, peak_cap_gb=3)


def test_changed_context_and_wrong_term_citation_stay_unsure_for_projection(visit):
    turns, proposals, payload = visit
    payload["boosted"][1] = "Did you bring 10 mg?"
    payload["medasr"][1] = "You requested 20 mg."

    def run(number):
        return run_pairing(
            b"synthetic stand-in", label_roles(turns, lambda _: proposals), FakeRecognizers(payload),
            [Term("metformin", "drug"), Term("10 mg", "dose"), Term("20 mg", "dose")],
            frozenset({"metformin"}), lambda text, _: dict(enumerate(text.split(" | "), 1)),
            lambda diff, _: Vote(diff.line, number, "medasr"), lambda *_: True,
        )["P3"]

    assert run(1).findings[0].choice == "medasr"
    assert run(2).findings[0].choice == "unsure"
    assert run(1).evaluation_lines[1] == payload["boosted"][1]


def test_empty_receipt_reports_all_rows_missing(monkeypatch, capsys):
    from cosmas_os.speech_t1.__main__ import main

    monkeypatch.setattr("sys.argv", ["speech_t1", str(FIXTURE.with_name("unmeasured.json"))])
    main()
    report = json.loads(capsys.readouterr().out)
    assert report["phone_gate"] == "missing"
    assert list(report["rows"]) == [str(i) for i in range(1, 13)]
    assert all(row["status"] == "missing" and row["proposed"] for row in report["rows"].values())


def test_optional_iphone12_receipt_has_no_gate(monkeypatch, capsys, tmp_path):
    from cosmas_os.speech_t1.__main__ import main

    receipt = tmp_path / "iphone12.json"
    receipt.write_text(json.dumps({"phone": PHONE}))
    monkeypatch.setattr("sys.argv", ["speech_t1", "--iphone12", str(receipt)])
    main()
    assert json.loads(capsys.readouterr().out)["phone_gate"] == "reference only"


@pytest.fixture
def network_attempts(monkeypatch):
    """Record and refuse every socket, name lookup and child process this test tries."""
    attempts = []

    def refuse(name):
        def call(*_args, **_kwargs):
            attempts.append(name)
            raise OSError(f"network refused: {name}")
        return call

    for name in ("connect", "connect_ex", "sendto", "bind"):
        monkeypatch.setattr(socket.socket, name, refuse(name))
    for name in ("getaddrinfo", "create_connection"):
        monkeypatch.setattr(socket, name, refuse(name))
    monkeypatch.setattr(subprocess, "Popen", refuse("Popen"))
    return attempts


def test_e0_speech_arms_open_no_network_while_holding_audio(visit, network_attempts, monkeypatch, capsys):
    """E0: the Linux speech code (fake recognizers) has no path that carries audio out."""
    from cosmas_os.eval_harness.speech_baseline import run_speech_baseline_bundle
    from cosmas_os.speech_t1.__main__ import main

    turns, proposals, payload = visit
    arms = run_pairing(
        b"synthetic stand-in", label_roles(turns, lambda _: proposals), FakeRecognizers(payload),
        [Term("metformin", "drug")], frozenset({"metformin"}),
        lambda text, _: dict(enumerate(text.split(" | "), 1)),
        lambda diff, _: Vote(diff.line, diff.term_number, "medasr"), lambda *_: True, ("metformin",),
    )
    assert set(arms) == {"P1-regions", "P1-mix", "P2", "P3"}
    assert "synthetic stand-in" not in repr(arms)
    local = [arm for arm in run_speech_baseline_bundle()["arms"] if arm["is_local"]]
    assert len(local) == 2 and all(arm["audio_egress_bytes"] == 0 for arm in local)
    monkeypatch.setattr("sys.argv", ["speech_t1", str(FIXTURE.with_name("unmeasured.json"))])
    main()
    assert json.loads(capsys.readouterr().out)["phone_gate"] == "missing"
    assert network_attempts == []


def test_e0_network_recorder_sees_a_swallowed_attempt(network_attempts):
    for attempt in (
        lambda: urllib.request.urlopen("http://127.0.0.1:9/"),
        lambda: socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b"x", ("127.0.0.1", 9)),
        lambda: subprocess.run(["true"], check=False),
    ):
        before = len(network_attempts)
        with contextlib.suppress(OSError):
            attempt()
        assert len(network_attempts) > before
