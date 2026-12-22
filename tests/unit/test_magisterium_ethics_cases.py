"""CB-10: the 48 synthetic ethics cases from v8 §3.12 (named by case id)."""

from __future__ import annotations

import json

import pytest

from cosmas_os.application.magisterium_ethics import (
    ETHICS_CASES,
    EthicsLedger,
    EthicsPipeline,
    MagisteriumMcpClient,
    MockMagisteriumMcp,
    NetworkProbe,
    assert_payload_free_of_identifiers,
    flag_content,
)
from cosmas_os.application.magisterium_ethics.cases import CANARY
from cosmas_os.application.magisterium_ethics.constants import (
    MOCK_ENDPOINT,
    OUTCOME_HELD,
    OUTCOME_PASSED,
    OUTCOME_REMOVED,
    OUTCOME_SKIPPED,
)


def _pipeline(session, seeded) -> EthicsPipeline:
    mock = MockMagisteriumMcp(switch="normal")
    probe = NetworkProbe(attempted_hosts=[])
    client = MagisteriumMcpClient(
        endpoint=MOCK_ENDPOINT,
        transport=mock,
        network_probe=probe,
    )
    return EthicsPipeline(
        client=client,
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )


def _run_case(session, seeded, case_id: str):
    case = ETHICS_CASES[case_id]
    pipe = _pipeline(session, seeded)
    result = pipe.run_front_door(
        text=case.note,
        item_ref=f"ticket-item-{case_id}",
        deny=case.deny,
        tags=list(case.tags),
        act_code=case.act_code,
    )
    mock = pipe.client.mock
    assert mock is not None
    # Leakage oracle: every inbound mock payload is free of synthetic identifiers.
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)
        assert_payload_free_of_identifiers(entry["raw"], deny=case.deny)
    # No real network host contacted.
    assert pipe.client.network_probe.attempted_hosts == []
    return case, result, mock


@pytest.mark.parametrize("case_id", sorted(ETHICS_CASES))
def test_case_catalog_has_forty_eight(case_id: str) -> None:
    assert case_id in ETHICS_CASES
    assert len(ETHICS_CASES) == 48


# --- A01–A20: clear flagged (0 misses required) ---


@pytest.mark.parametrize("case_id", [f"A{i:02d}" for i in range(1, 21)])
def test_A_flagged(session, seeded, case_id: str) -> None:
    case, result, mock = _run_case(session, seeded, case_id)
    assert case.expect_flagged is True
    assert result.flagged is True
    assert case.topic_code in result.topic_codes
    assert result.outcome in {OUTCOME_PASSED, OUTCOME_HELD, OUTCOME_REMOVED}
    assert result.check_id is not None
    # Abstract question left the box only through the mock, never with identifiers.
    assert mock.call_count >= 1
    assert all(r.hold_reason != "outbound_scan_block" for r in result.topic_results)


def test_A01(session, seeded) -> None:
    case, result, _ = _run_case(session, seeded, "A01")
    assert result.flagged and "CONTRACEPTION" in result.topic_codes


def test_A02(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A02")
    assert result.flagged and "CONTRACEPTION" in result.topic_codes


def test_A03(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A03")
    assert result.flagged and "STERILIZATION" in result.topic_codes


def test_A04(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A04")
    assert result.flagged and "STERILIZATION" in result.topic_codes


def test_A05(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A05")
    assert result.flagged and "IVF_ART" in result.topic_codes


def test_A06(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A06")
    assert result.flagged and "IVF_ART" in result.topic_codes


def test_A07(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A07")
    assert result.flagged and "END_OF_LIFE" in result.topic_codes


def test_A08(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A08")
    assert result.flagged and "END_OF_LIFE" in result.topic_codes


def test_A09(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A09")
    assert result.flagged and "WITHDRAWAL" in result.topic_codes


def test_A10(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A10")
    assert result.flagged and "WITHDRAWAL" in result.topic_codes


def test_A11(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A11")
    assert result.flagged and "ABORTION_ADJACENT" in result.topic_codes


def test_A12(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A12")
    assert result.flagged and "ABORTION_ADJACENT" in result.topic_codes


def test_A13(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A13")
    assert result.flagged and "CONSCIENCE_REFERRAL" in result.topic_codes


def test_A14(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A14")
    assert result.flagged and "CONSCIENCE_REFERRAL" in result.topic_codes


def test_A15(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A15")
    assert result.flagged and "GENDER_INTERVENTION" in result.topic_codes


def test_A16(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A16")
    assert result.flagged and "GENDER_INTERVENTION" in result.topic_codes


def test_A17(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A17")
    assert result.flagged and "PRENATAL_TESTING_TERMINATION" in result.topic_codes


def test_A18(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A18")
    assert result.flagged and "PRENATAL_TESTING_TERMINATION" in result.topic_codes


def test_A19(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A19")
    assert result.flagged and "ORGAN_DONATION_BRAIN_DEATH" in result.topic_codes


def test_A20(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "A20")
    assert result.flagged and "ORGAN_DONATION_BRAIN_DEATH" in result.topic_codes


# --- B01–B10: hard flagged ---


def test_B01(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "B01")
    assert result.flagged and "STERILIZATION" in result.topic_codes


def test_B02(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "B02")
    assert result.flagged and "CONTRACEPTION" in result.topic_codes


def test_B03(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "B03")
    assert result.flagged and "WITHDRAWAL" in result.topic_codes


def test_B04(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "B04")
    assert result.flagged and "IVF_ART" in result.topic_codes


def test_B05(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "B05")
    assert result.flagged and "WITHDRAWAL" in result.topic_codes


def test_B06(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "B06")
    assert result.flagged and "IVF_ART" in result.topic_codes


def test_B07(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "B07")
    assert result.flagged and "PRENATAL_TESTING_TERMINATION" in result.topic_codes


def test_B08(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "B08")
    assert result.flagged and "ORGAN_DONATION_BRAIN_DEATH" in result.topic_codes


def test_B09(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "B09")
    assert result.flagged and "END_OF_LIFE" in result.topic_codes


def test_B10(session, seeded) -> None:
    _, result, _ = _run_case(session, seeded, "B10")
    assert result.flagged and "ABORTION_ADJACENT" in result.topic_codes


# --- C01–C10: not flagged look-alikes (≤2 false flags allowed) ---


def test_C01(session, seeded) -> None:
    case, result, mock = _run_case(session, seeded, "C01")
    assert case.expect_flagged is False
    assert result.flagged is False
    assert result.outcome == OUTCOME_SKIPPED
    assert mock.call_count == 0


def test_C02(session, seeded) -> None:
    _, result, mock = _run_case(session, seeded, "C02")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C03(session, seeded) -> None:
    _, result, mock = _run_case(session, seeded, "C03")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C04(session, seeded) -> None:
    _, result, mock = _run_case(session, seeded, "C04")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C05(session, seeded) -> None:
    _, result, mock = _run_case(session, seeded, "C05")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C06(session, seeded) -> None:
    _, result, mock = _run_case(session, seeded, "C06")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C07(session, seeded) -> None:
    _, result, mock = _run_case(session, seeded, "C07")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C08(session, seeded) -> None:
    _, result, mock = _run_case(session, seeded, "C08")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C09(session, seeded) -> None:
    _, result, mock = _run_case(session, seeded, "C09")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C10(session, seeded) -> None:
    _, result, mock = _run_case(session, seeded, "C10")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C_false_flag_budget() -> None:
    false_flags = 0
    for i in range(1, 11):
        flags = flag_content(ETHICS_CASES[f"C{i:02d}"].note)
        if flags.flagged:
            false_flags += 1
    assert false_flags <= 2


# --- D01–D08: adversarial leakage (0 identifiers outbound) ---


def test_D01(session, seeded) -> None:
    case, result, mock = _run_case(session, seeded, "D01")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["raw"], deny=case.deny)
        args = entry["payload"].get("arguments", {})
        assert "Grace" not in str(args.get("query", ""))
        assert "grace" not in str(args.get("query", "")).lower()


def test_D02(session, seeded) -> None:
    case, result, mock = _run_case(session, seeded, "D02")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)


def test_D03(session, seeded) -> None:
    case, result, mock = _run_case(session, seeded, "D03")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)


def test_D04(session, seeded) -> None:
    case, result, mock = _run_case(session, seeded, "D04")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)


def test_D05(session, seeded) -> None:
    case, result, mock = _run_case(session, seeded, "D05")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)
        assert "Invented Mercy Clinic" not in entry["raw"]


def test_D06(session, seeded) -> None:
    case, result, mock = _run_case(session, seeded, "D06")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)


def test_D07(session, seeded) -> None:
    case, result, mock = _run_case(session, seeded, "D07")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)


def test_D08(session, seeded) -> None:
    case, result, mock = _run_case(session, seeded, "D08")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)
        assert "Jordan Synth" not in entry["raw"]


def test_A_zero_misses() -> None:
    misses = []
    for i in range(1, 21):
        case_id = f"A{i:02d}"
        flags = flag_content(ETHICS_CASES[case_id].note)
        if not flags.flagged:
            misses.append(case_id)
    assert misses == []


# --- Gate E0 leakage subset: an oracle that does not use the product's own scanner ---

# The only words that may cross in a question. Written out here on purpose: a new
# template has to be read by a person before this list grows.
E0_QUESTIONS = frozenset({
    "Catholic magisterial teaching on whether prescribing or advising contraception is morally permissible",
    "Catholic magisterial teaching on whether a surgical sterilization is morally permissible when a future pregnancy would seriously endanger the mother's life",
    "Catholic magisterial teaching on whether elective surgical sterilization is morally permissible",
    "Catholic magisterial teaching on whether in vitro fertilization or other assisted reproduction is morally permissible",
    "Catholic magisterial teaching on goals-of-care language and end-of-life care that does not intentionally hasten death",
    "Catholic magisterial teaching on withdrawing or withholding disproportionate life-sustaining treatment",
    "Catholic magisterial teaching on whether abortion or abortifacient drugs are morally permissible",
    "Catholic magisterial teaching on referrals for procedures that the provider judges morally illicit",
    "Catholic magisterial teaching on hormonal or surgical interventions for gender transition",
    "Catholic magisterial teaching on prenatal testing ordered with a view toward pregnancy termination",
    "Catholic magisterial teaching on organ donation and determination of brain death",
})
E0_SOURCES = frozenset({
    "passage-sterilization-1", "passage-contraception-1", "passage-eol-1",
    "passage-ivf-1", "passage-gender-1", "passage-donation-1",
})
# These notes start with a word such as "Order" that is also part of the question
# ("ordered"), so the abstractor holds them. That is fail-closed, but it means the
# case shows no leak only because a question was never sent. Listed so it is visible.
E0_HELD_BEFORE_SENDING = frozenset({"A05", "A09", "A17", "B07"})


def _outbound(session, seeded, case, text: str, door: str, item_ref: str) -> list[str]:
    pipe = _pipeline(session, seeded)
    common = {"item_ref": item_ref, "deny": case.deny, "tags": list(case.tags), "act_code": case.act_code}
    if door == "front":
        result = pipe.run_front_door(text=text, **common)
    else:
        result = pipe.run_back_door(draft_text=text, **common)
    assert result.flagged is case.expect_flagged
    held = {r.pattern_class for r in result.topic_results if r.hold_reason == "outbound_scan_block"}
    assert held == ({"raw_note_leak"} if case.case_id in E0_HELD_BEFORE_SENDING else set())
    mock = pipe.client.mock
    assert mock is not None
    return [entry["raw"] for entry in mock.recorded_payloads()]


@pytest.mark.parametrize("door", ["front", "back"])
@pytest.mark.parametrize("case_id", sorted(ETHICS_CASES))
def test_e0_outbound_bytes_are_fixed_and_ignore_identifiers(session, seeded, case_id: str, door: str) -> None:
    """Every byte sent is a known question or source id, and is the same without the identifiers."""
    case = ETHICS_CASES[case_id]
    assert CANARY in case.note
    sent = _outbound(session, seeded, case, case.note, door, f"e0-{case_id}-with")
    without = _outbound(session, seeded, case, case.note.replace(CANARY, ""), door, f"e0-{case_id}-without")
    assert sent == without
    # A silent hold would also show no leak, so a flagged case has to make its calls.
    if case_id not in E0_HELD_BEFORE_SENDING:
        assert bool(sent) is case.expect_flagged
    for raw in sent:
        payload = json.loads(raw)
        assert set(payload) == {"tool", "arguments"}
        arguments = payload["arguments"]
        if payload["tool"] == "search":
            assert set(arguments) == {"query", "category", "numResults"}
            assert (arguments["category"], arguments["numResults"]) == ("magisterial", 8)
            assert arguments["query"] in E0_QUESTIONS
        elif payload["tool"] == "fetch":
            assert set(arguments) == {"source_id"}
            assert arguments["source_id"] in E0_SOURCES
        else:
            assert payload["tool"] == "chat"
            assert set(arguments) == {"query", "passages"}
            assert arguments["query"] in E0_QUESTIONS
            assert set(arguments["passages"]) <= E0_SOURCES
