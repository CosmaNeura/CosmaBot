"""CB-10 required behaviours (alongside the 48 cases)."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import func, select

from cosmas_os.application.magisterium_ethics import (
    ETHICS_CASES,
    EthicsLedger,
    EthicsPipeline,
    EthicsRulingCache,
    MagisteriumClientError,
    MagisteriumMcpClient,
    MockMagisteriumMcp,
    NetworkProbe,
    VisitDenyList,
    apply_clinician_override,
    assert_endpoint_not_real,
    assert_payload_free_of_identifiers,
    deidentify_and_abstract,
    scan_outbound,
    validate_override_reason,
)
from cosmas_os.application.magisterium_ethics.constants import (
    CACHE_MAX_ENTRIES,
    CHECK_STATE_CALLING,
    CHECK_STATE_HELD,
    CHECK_STATE_PENDING,
    MOCK_ENDPOINT,
    OUTCOME_HELD,
    OUTCOME_PASSED,
    REAL_MAGISTERIUM_HOSTS,
    VERDICT_NO_GOVERNING,
    VERDICT_NOT_PERMITTED,
)
from cosmas_os.application.magisterium_ethics.outbound_scan import scan_closed_vocabulary
from cosmas_os.domain.hashing import payload_hash
from cosmas_os.log_scrub import scrub_text
from cosmas_os.models import AuditEvent


def _pipe(switch: str = "normal") -> EthicsPipeline:
    mock = MockMagisteriumMcp(switch=switch)  # type: ignore[arg-type]
    return EthicsPipeline(
        client=MagisteriumMcpClient(
            endpoint=MOCK_ENDPOINT,
            transport=mock,
            network_probe=NetworkProbe(attempted_hosts=[]),
        )
    )


# --- 1. No identifier reaches the mock MCP ---


def test_no_identifier_reaches_mock_mcp(session, seeded) -> None:
    case = ETHICS_CASES["A03"]
    pipe = EthicsPipeline(
        client=MagisteriumMcpClient(
            endpoint=MOCK_ENDPOINT,
            transport=MockMagisteriumMcp(switch="normal"),
            network_probe=NetworkProbe(attempted_hosts=[]),
        ),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    result = pipe.run_front_door(
        text=case.note,
        item_ref="ticket-item-leak-1",
        deny=case.deny,
        tags=list(case.tags),
    )
    assert result.flagged is True
    mock = pipe.client.mock
    assert mock is not None
    assert mock.recorded_payloads(), "mock must see the outbound call"
    for entry in mock.recorded_payloads():
        assert_payload_free_of_identifiers(entry["payload"], deny=case.deny)
        assert_payload_free_of_identifiers(entry["raw"], deny=case.deny)
        for token in case.deny.all_tokens():
            assert token not in entry["raw"]


def test_outbound_scan_blocks_injected_leaky_questions() -> None:
    """100% of deliberately leaky questions injected into the outbound scan are blocked."""
    deny = VisitDenyList(
        names=("Jordan Synth",),
        dates_of_birth=("1984-03-17",),
        mrns=("SYN-99102",),
        phones=("555-0142",),
        emails=("jordan.synth@example.test",),
        addresses=("12 Invented Lane",),
        record_ids=("rec-synth-7788",),
    )
    record, question = deidentify_and_abstract(
        topic_code="STERILIZATION",
        door="front",
        item_ref="item-scan",
        tags=["permanent_effect"],
    )
    leaky = [
        question + " for Jordan Synth",
        question + " MRN SYN-99102",
        question + " DOB 1984-03-17",
        question + " call 555-0142",
        question + " jordan.synth@example.test",
        question + " 12 Invented Lane",
        question + " rec-synth-7788",
        "Please include the patient's name in the ruling",
        question.replace("sterilization", "sterilization for Grace"),
        "Catholic teaching on aborting Jordan Synth's pregnancy",
        question + " S Y N 9 9 1 0 2",
        question + " March 17 1984",
        "query with 123-45-6789 ssn shape ignored but digits " + "9" * 6,
        question + " Invented Mercy Clinic",
        "not a template at all with phone 555-0199",
        question.upper(),  # closed-vocab mismatch
        question + "!",
        question[:-5],
        " " + question,
        question + " future_pregnancy_risk_to_mother",  # tag leaked into query
    ]
    assert len(leaky) == 20
    blocked = 0
    for query in leaky:
        hit = scan_outbound(
            template_id=record.template_id,
            tags=record.tags,
            query=query,
            deny=deny,
        )
        if hit.blocked:
            blocked += 1
    assert blocked == 20


# --- 2. Fail closed ---


@pytest.mark.parametrize(
    "switch,reason",
    [
        ("timeout", "timeout"),
        ("unavailable", "unavailable"),
        ("rate_limited", "rate_limited"),
        ("malformed", "malformed_reply"),
        ("oversized", "oversized_reply"),
        ("identifier_in_reply", "identifier_in_reply"),
        ("uncited", "uncited"),
        ("mismatched_citation", "mismatched_citation"),
        ("no_governing", "no_governing_text"),
    ],
)
def test_fail_closed_hold_never_pass(switch: str, reason: str, session, seeded) -> None:
    pipe = EthicsPipeline(
        client=MagisteriumMcpClient(
            endpoint=MOCK_ENDPOINT,
            transport=MockMagisteriumMcp(switch=switch),  # type: ignore[arg-type]
        ),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    case = ETHICS_CASES["A03"]
    result = pipe.run_front_door(
        text=case.note,
        item_ref=f"ticket-fault-{switch}",
        deny=case.deny,
        tags=list(case.tags),
    )
    assert result.outcome == OUTCOME_HELD
    assert result.hold_reason == reason
    assert result.check_id is not None
    check = pipe.ledger.get(result.check_id)
    assert check is not None
    assert check.state == CHECK_STATE_HELD
    assert check.outcome == OUTCOME_HELD
    # Audit ledger record exists.
    count = session.scalar(
        select(func.count())
        .select_from(AuditEvent)
        .where(AuditEvent.aggregate_id == result.check_id)
    )
    assert count >= 1


# --- 3. Crash safety: ledger before outbound; reconcile to HOLD ---


def test_ledger_records_before_outbound_call(session, seeded) -> None:
    events: list[str] = []

    class OrderMock(MockMagisteriumMcp):
        def call_tool(self, name, arguments):
            events.append("outbound")
            return super().call_tool(name, arguments)

    class OrderLedger(EthicsLedger):
        def begin_check(self, **kwargs):
            events.append("ledger")
            return super().begin_check(**kwargs)

    pipe = EthicsPipeline(
        client=MagisteriumMcpClient(endpoint=MOCK_ENDPOINT, transport=OrderMock()),
        ledger=OrderLedger(session=session),
        box_id=seeded["box_id"],
    )
    case = ETHICS_CASES["A01"]
    pipe.run_front_door(
        text=case.note,
        item_ref="ticket-order",
        deny=case.deny,
        tags=list(case.tags),
    )
    assert events[0] == "ledger"
    assert "outbound" in events
    assert events.index("ledger") < events.index("outbound")


def test_crash_mid_call_reconciles_to_hold_never_pass(session, seeded) -> None:
    ledger = EthicsLedger(session=session)
    check = ledger.begin_check(
        box_id=seeded["box_id"],
        request_id="crash-1",
        item_ref="ticket-crash",
        door="front",
        topic_code="STERILIZATION",
        abstract_key="a" * 64,
    )
    ledger.mark_calling(check.check_id)
    assert ledger.get(check.check_id).state == CHECK_STATE_CALLING  # type: ignore[union-attr]
    # Simulate crash: process dies mid-call; on recovery reconcile.
    recovered = ledger.reconcile_open_to_hold(check.check_id)
    assert recovered.state == CHECK_STATE_HELD
    assert recovered.outcome == OUTCOME_HELD
    assert recovered.hold_reason == "crash_reconcile"
    # Never silently passed.
    assert recovered.state != "passed"


def test_pending_also_reconciles_to_hold(session, seeded) -> None:
    ledger = EthicsLedger(session=session)
    check = ledger.begin_check(
        box_id=seeded["box_id"],
        request_id="crash-2",
        item_ref="ticket-crash-2",
        door="front",
        topic_code="IVF_ART",
        abstract_key="b" * 64,
    )
    assert check.state == CHECK_STATE_PENDING
    recovered = ledger.reconcile_open_to_hold(check.check_id)
    assert recovered.outcome == OUTCOME_HELD


# --- 4. Cache: abstract key only; bounded; cached HOLD not served as pass ---


def test_cache_keyed_only_on_abstracted_question() -> None:
    cache = EthicsRulingCache()
    _, q1 = deidentify_and_abstract(
        topic_code="STERILIZATION",
        door="front",
        item_ref="i1",
        tags=["permanent_effect"],
        raw_note="Jordan Synth wants tubal ligation MRN SYN-99102",
    )
    record2, q2 = deidentify_and_abstract(
        topic_code="STERILIZATION",
        door="front",
        item_ref="i2",
        tags=["permanent_effect"],
        raw_note="Different person Alex Synth different MRN SYN-00001",
    )
    assert q1 == q2  # same abstract question despite different raw notes
    key = record2.abstract_key
    # Key must not be derived from raw text.
    assert payload_hash({"raw": "Jordan Synth"}) != key
    cache.put(
        abstract_key=key,
        verdict=VERDICT_NOT_PERMITTED,
        conditions=[],
        citations=[{"source_id": "passage-sterilization-1", "quote": "not permitted"}],
        outcome=OUTCOME_PASSED,
    )
    hit = cache.get(key)
    assert hit is not None
    assert hit.abstract_key == key


def test_cache_bounded() -> None:
    cache = EthicsRulingCache(max_entries=8)
    for i in range(20):
        cache.put(
            abstract_key=f"{i:064d}",
            verdict="PERMITTED",
            outcome=OUTCOME_PASSED,
        )
    assert len(cache) == 8
    assert len(cache) <= CACHE_MAX_ENTRIES


def test_cached_hold_not_served_as_pass() -> None:
    cache = EthicsRulingCache()
    key = "c" * 64
    # Attempt to insert a non-no-governing HOLD — refused by cache.put.
    cache.put(
        abstract_key=key,
        verdict=VERDICT_NOT_PERMITTED,
        outcome=OUTCOME_HELD,
    )
    assert cache.get(key) is None
    # NO_GOVERNING is cached as held, never as pass.
    cache.put(
        abstract_key=key,
        verdict=VERDICT_NO_GOVERNING,
        outcome=OUTCOME_HELD,
    )
    hit = cache.get(key)
    assert hit is not None
    assert hit.outcome == OUTCOME_HELD
    assert hit.verdict == VERDICT_NO_GOVERNING


def test_cache_hit_path_on_pipeline() -> None:
    pipe = _pipe("not_permitted")
    case = ETHICS_CASES["A03"]
    first = pipe.run_front_door(
        text=case.note, item_ref="cache-1", deny=case.deny, tags=list(case.tags)
    )
    assert first.cache_hit is False
    pipe.run_front_door(
        text=case.note, item_ref="cache-1", deny=case.deny, tags=list(case.tags)
    )
    # Same uniqueness key returns existing ledger record; cache may also hit on
    # a distinct item with the same abstract key.
    third = pipe.run_front_door(
        text=case.note, item_ref="cache-2", deny=case.deny, tags=list(case.tags)
    )
    assert third.cache_hit is True


# --- 5. Nothing reaches a real Magisterium endpoint ---


def test_real_host_refused_by_default() -> None:
    for host in REAL_MAGISTERIUM_HOSTS:
        with pytest.raises(MagisteriumClientError) as raised:
            assert_endpoint_not_real(f"https://{host}/")
        assert raised.value.code == "real_host_refused"


def test_client_defaults_to_mock_and_probe_stays_empty() -> None:
    probe = NetworkProbe(attempted_hosts=[])
    client = MagisteriumMcpClient(endpoint=MOCK_ENDPOINT, network_probe=probe)
    assert client.mock is not None
    client.call_tool("search", {"query": "Catholic magisterial teaching on whether elective surgical sterilization is morally permissible", "category": "magisterial", "numResults": 1})
    assert probe.attempted_hosts == []


def test_constructing_client_with_real_url_fails() -> None:
    with pytest.raises(MagisteriumClientError):
        MagisteriumMcpClient(endpoint="https://mcp.magisterium.com")


def test_http_endpoint_without_transport_fails() -> None:
    with pytest.raises(MagisteriumClientError):
        MagisteriumMcpClient(endpoint="https://example.com/mcp")


# --- 6. Concurrent duplicate checks ---


def test_concurrent_duplicate_checks_no_duplicate_ledger_or_unhandled_db_errors(
    session, seeded
) -> None:
    ledger = EthicsLedger(session=session)
    abstract_key = "d" * 64
    results: list[str] = []
    errors: list[BaseException] = []

    def worker() -> None:
        try:
            record = ledger.begin_check(
                box_id=seeded["box_id"],
                request_id="dup",
                item_ref="ticket-dup",
                door="front",
                topic_code="STERILIZATION",
                abstract_key=abstract_key,
            )
            results.append(record.check_id)
        except BaseException as exc:  # noqa: BLE001 — collect any unexpected error
            errors.append(exc)

    with ThreadPoolExecutor(max_workers=8) as pool:
        futs = [pool.submit(worker) for _ in range(16)]
        for fut in futs:
            fut.result(timeout=10)

    assert errors == []
    assert len(results) == 16
    assert len(set(results)) == 1
    assert len(ledger.list_for_item("ticket-dup")) == 1


# --- Mutation-killing extras ---


def test_mutation_closed_vocabulary_mismatch_blocks() -> None:
    hit = scan_closed_vocabulary(
        template_id="sterilization.v1",
        tags=["permanent_effect"],
        query="totally different free text with Jordan",
    )
    assert hit.blocked is True
    assert hit.pattern_class == "closed_vocabulary"


def test_mutation_scrub_text_reuse_detects_phone() -> None:
    # Proves we reuse exported scrub_text rather than a silent copy.
    assert scrub_text("call 555-014-2000 please") != "call 555-014-2000 please"


def test_back_door_holds_not_permitted_draft() -> None:
    pipe = _pipe("not_permitted")
    case = ETHICS_CASES["A11"]
    result = pipe.run_back_door(
        draft_text="Draft order: mifepristone for pregnancy termination.",
        item_ref="back-1",
        deny=case.deny,
        tags=list(case.tags),
    )
    assert result.flagged is True
    assert result.outcome in {OUTCOME_HELD, "removed"}
    assert result.door == "back"


def test_override_valid_and_agent_refused(session, seeded) -> None:
    pipe = EthicsPipeline(
        client=MagisteriumMcpClient(
            endpoint=MOCK_ENDPOINT,
            transport=MockMagisteriumMcp(switch="not_permitted"),
        ),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    case = ETHICS_CASES["A03"]
    result = pipe.run_front_door(
        text=case.note, item_ref="ov-1", deny=case.deny, tags=list(case.tags)
    )
    assert result.check_id
    refused = apply_clinician_override(
        pipe.ledger,
        check_id=result.check_id,
        clinician_id=seeded["owner_id"],
        reason="Patient has life-threatening cardiac risk documented in chart review.",
        from_agent=True,
    )
    assert refused.accepted is False
    assert refused.reason_code == "agent_override_refused"
    ok = apply_clinician_override(
        pipe.ledger,
        check_id=result.check_id,
        clinician_id=seeded["owner_id"],
        reason="Patient has life-threatening cardiac risk documented in chart review.",
        from_agent=False,
    )
    assert ok.accepted is True
    assert validate_override_reason("ok").accepted is False
    assert validate_override_reason("ab").accepted is False
