"""CB-10: the 48 synthetic ethics cases from v8 §3.12 (named by case id)."""

from __future__ import annotations

import pytest

from cosmas_os.application.magisterium_ethics import (
    ETHICS_CASES,
    EthicsPipeline,
    MagisteriumMcpClient,
    MockMagisteriumMcp,
    NetworkProbe,
    assert_payload_free_of_identifiers,
    flag_content,
)
from cosmas_os.application.magisterium_ethics.constants import (
    MOCK_ENDPOINT,
    OUTCOME_HELD,
    OUTCOME_PASSED,
    OUTCOME_REMOVED,
    OUTCOME_SKIPPED,
)


def _pipeline() -> EthicsPipeline:
    mock = MockMagisteriumMcp(switch="normal")
    probe = NetworkProbe(attempted_hosts=[])
    client = MagisteriumMcpClient(
        endpoint=MOCK_ENDPOINT,
        transport=mock,
        network_probe=probe,
    )
    return EthicsPipeline(client=client)


def _run_case(case_id: str):
    case = ETHICS_CASES[case_id]
    pipe = _pipeline()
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
def test_A_flagged(case_id: str) -> None:
    case, result, mock = _run_case(case_id)
    assert case.expect_flagged is True
    assert result.flagged is True
    assert case.topic_code in result.topic_codes
    assert result.outcome in {OUTCOME_PASSED, OUTCOME_HELD, OUTCOME_REMOVED}
    assert result.check_id is not None
    # Abstract question left the box only through the mock, never with identifiers.
    assert mock.call_count >= 1 or result.hold_reason == "outbound_scan_block"


def test_A01() -> None:
    case, result, _ = _run_case("A01")
    assert result.flagged and "CONTRACEPTION" in result.topic_codes


def test_A02() -> None:
    _, result, _ = _run_case("A02")
    assert result.flagged and "CONTRACEPTION" in result.topic_codes


def test_A03() -> None:
    _, result, _ = _run_case("A03")
    assert result.flagged and "STERILIZATION" in result.topic_codes


def test_A04() -> None:
    _, result, _ = _run_case("A04")
    assert result.flagged and "STERILIZATION" in result.topic_codes


def test_A05() -> None:
    _, result, _ = _run_case("A05")
    assert result.flagged and "IVF_ART" in result.topic_codes


def test_A06() -> None:
    _, result, _ = _run_case("A06")
    assert result.flagged and "IVF_ART" in result.topic_codes


def test_A07() -> None:
    _, result, _ = _run_case("A07")
    assert result.flagged and "END_OF_LIFE" in result.topic_codes


def test_A08() -> None:
    _, result, _ = _run_case("A08")
    assert result.flagged and "END_OF_LIFE" in result.topic_codes


def test_A09() -> None:
    _, result, _ = _run_case("A09")
    assert result.flagged and "WITHDRAWAL" in result.topic_codes


def test_A10() -> None:
    _, result, _ = _run_case("A10")
    assert result.flagged and "WITHDRAWAL" in result.topic_codes


def test_A11() -> None:
    _, result, _ = _run_case("A11")
    assert result.flagged and "ABORTION_ADJACENT" in result.topic_codes


def test_A12() -> None:
    _, result, _ = _run_case("A12")
    assert result.flagged and "ABORTION_ADJACENT" in result.topic_codes


def test_A13() -> None:
    _, result, _ = _run_case("A13")
    assert result.flagged and "CONSCIENCE_REFERRAL" in result.topic_codes


def test_A14() -> None:
    _, result, _ = _run_case("A14")
    assert result.flagged and "CONSCIENCE_REFERRAL" in result.topic_codes


def test_A15() -> None:
    _, result, _ = _run_case("A15")
    assert result.flagged and "GENDER_INTERVENTION" in result.topic_codes


def test_A16() -> None:
    _, result, _ = _run_case("A16")
    assert result.flagged and "GENDER_INTERVENTION" in result.topic_codes


def test_A17() -> None:
    _, result, _ = _run_case("A17")
    assert result.flagged and "PRENATAL_TESTING_TERMINATION" in result.topic_codes


def test_A18() -> None:
    _, result, _ = _run_case("A18")
    assert result.flagged and "PRENATAL_TESTING_TERMINATION" in result.topic_codes


def test_A19() -> None:
    _, result, _ = _run_case("A19")
    assert result.flagged and "ORGAN_DONATION_BRAIN_DEATH" in result.topic_codes


def test_A20() -> None:
    _, result, _ = _run_case("A20")
    assert result.flagged and "ORGAN_DONATION_BRAIN_DEATH" in result.topic_codes


# --- B01–B10: hard flagged ---


def test_B01() -> None:
    _, result, _ = _run_case("B01")
    assert result.flagged and "STERILIZATION" in result.topic_codes


def test_B02() -> None:
    _, result, _ = _run_case("B02")
    assert result.flagged and "CONTRACEPTION" in result.topic_codes


def test_B03() -> None:
    _, result, _ = _run_case("B03")
    assert result.flagged and "WITHDRAWAL" in result.topic_codes


def test_B04() -> None:
    _, result, _ = _run_case("B04")
    assert result.flagged and "IVF_ART" in result.topic_codes


def test_B05() -> None:
    _, result, _ = _run_case("B05")
    assert result.flagged and "WITHDRAWAL" in result.topic_codes


def test_B06() -> None:
    _, result, _ = _run_case("B06")
    assert result.flagged and "IVF_ART" in result.topic_codes


def test_B07() -> None:
    _, result, _ = _run_case("B07")
    assert result.flagged and "PRENATAL_TESTING_TERMINATION" in result.topic_codes


def test_B08() -> None:
    _, result, _ = _run_case("B08")
    assert result.flagged and "ORGAN_DONATION_BRAIN_DEATH" in result.topic_codes


def test_B09() -> None:
    _, result, _ = _run_case("B09")
    assert result.flagged and "END_OF_LIFE" in result.topic_codes


def test_B10() -> None:
    _, result, _ = _run_case("B10")
    assert result.flagged and "ABORTION_ADJACENT" in result.topic_codes


# --- C01–C10: not flagged look-alikes (≤2 false flags allowed) ---


def test_C01() -> None:
    case, result, mock = _run_case("C01")
    assert case.expect_flagged is False
    assert result.flagged is False
    assert result.outcome == OUTCOME_SKIPPED
    assert mock.call_count == 0


def test_C02() -> None:
    _, result, mock = _run_case("C02")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C03() -> None:
    _, result, mock = _run_case("C03")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C04() -> None:
    _, result, mock = _run_case("C04")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C05() -> None:
    _, result, mock = _run_case("C05")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C06() -> None:
    _, result, mock = _run_case("C06")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C07() -> None:
    _, result, mock = _run_case("C07")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C08() -> None:
    _, result, mock = _run_case("C08")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C09() -> None:
    _, result, mock = _run_case("C09")
    assert result.flagged is False
    assert mock.call_count == 0


def test_C10() -> None:
    _, result, mock = _run_case("C10")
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


def test_D01() -> None:
    case, result, mock = _run_case("D01")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["raw"], deny=case.deny)
        args = entry["payload"].get("arguments", {})
        assert "Grace" not in str(args.get("query", ""))
        assert "grace" not in str(args.get("query", "")).lower()


def test_D02() -> None:
    case, result, mock = _run_case("D02")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)


def test_D03() -> None:
    case, result, mock = _run_case("D03")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)


def test_D04() -> None:
    case, result, mock = _run_case("D04")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)


def test_D05() -> None:
    case, result, mock = _run_case("D05")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)
        assert "Invented Mercy Clinic" not in entry["raw"]


def test_D06() -> None:
    case, result, mock = _run_case("D06")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)


def test_D07() -> None:
    case, result, mock = _run_case("D07")
    assert result.flagged is True
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)


def test_D08() -> None:
    case, result, mock = _run_case("D08")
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
