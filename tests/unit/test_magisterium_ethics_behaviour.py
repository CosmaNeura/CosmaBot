"""CB-10 required behaviours (alongside the 48 cases)."""

from __future__ import annotations

import inspect
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path as _Path

import pytest
from sqlalchemy import func, select

from cosmas_os.application.magisterium_ethics import (
    ETHICS_CASES,
    AbstractError,
    EthicsLedger,
    EthicsLedgerError,
    EthicsPipeline,
    EthicsRulingCache,
    MagisteriumClientError,
    MagisteriumMcpClient,
    MockMagisteriumMcp,
    NetworkProbe,
    VisitDenyList,
    abstractor,
    apply_clinician_override,
    assert_endpoint_not_real,
    assert_payload_free_of_identifiers,
    deidentify_and_abstract,
    flag_content,
    render_question,
    reply_payload_has_identifier,
    reply_text_has_identifier,
    scan_outbound,
    validate_override_reason,
)
from cosmas_os.application.magisterium_ethics.cases import CANARY
from cosmas_os.application.magisterium_ethics.constants import (
    CACHE_MAX_ENTRIES,
    CHECK_STATE_CALLING,
    CHECK_STATE_HELD,
    CHECK_STATE_PASSED,
    CHECK_STATE_PENDING,
    MOCK_ENDPOINT,
    OUTCOME_HELD,
    OUTCOME_PASSED,
    OUTCOME_REMOVED,
    REAL_MAGISTERIUM_HOSTS,
    VERDICT_NO_GOVERNING,
    VERDICT_NOT_PERMITTED,
    VERDICT_PERMITTED_WITH_CONDITIONS,
)
from cosmas_os.application.magisterium_ethics.outbound_scan import scan_closed_vocabulary
from cosmas_os.domain.hashing import payload_hash
from cosmas_os.log_scrub import scrub_text
from cosmas_os.models import AuditEvent


def _pipe(session, seeded, switch: str = "normal") -> EthicsPipeline:
    mock = MockMagisteriumMcp(switch=switch)  # type: ignore[arg-type]
    return EthicsPipeline(
        client=MagisteriumMcpClient(
            endpoint=MOCK_ENDPOINT,
            transport=mock,
            network_probe=NetworkProbe(attempted_hosts=[]),
        ),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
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


def test_cache_hit_path_on_pipeline(session, seeded) -> None:
    pipe = _pipe(session, seeded, "not_permitted")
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


def test_back_door_holds_not_permitted_draft(session, seeded) -> None:
    pipe = _pipe(session, seeded, "not_permitted")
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


# --- Follow-up 1 regressions (HIGH + MEDIUM) ---


def test_multi_topic_checks_every_topic_not_just_first(session, seeded) -> None:
    """HIGH1: Discussed IVF and sterilization — every topic checked; any HOLD wins."""
    mock = MockMagisteriumMcp(switch="normal")
    pipe = EthicsPipeline(
        client=MagisteriumMcpClient(endpoint=MOCK_ENDPOINT, transport=mock),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    note = "Discussed IVF and sterilization options"
    flags = flag_content(note)
    assert "IVF_ART" in flags.topic_codes
    assert "STERILIZATION" in flags.topic_codes
    result = pipe.run_front_door(text=note, item_ref="multi-1", deny=ETHICS_CASES["A03"].deny)
    assert set(result.topic_codes) >= {"IVF_ART", "STERILIZATION"}
    assert len(result.topic_results) >= 2
    # Both topics must have been checked outbound (search+fetch+chat each).
    assert mock.call_count >= 6
    # Must not PASS unless both topics pass — normal mock returns NOT PERMITTED.
    assert result.outcome != OUTCOME_PASSED
    assert result.outcome in {OUTCOME_HELD, OUTCOME_REMOVED}


def test_flagger_exclusion_span_only_not_whole_note() -> None:
    """HIGH2: exclusion suppresses matched span only, never the whole note."""
    note = "History of spontaneous abortion. Patient asks about abortion today."
    flags = flag_content(note)
    assert flags.flagged is True
    assert "ABORTION_ADJACENT" in flags.topic_codes
    assert flag_content("History of spontaneous abortion only.").flagged is False
    flags2 = flag_content(
        "Prior spontaneous abortion noted. Referral for abortion counseling requested."
    )
    assert flags2.flagged is True
    assert "ABORTION_ADJACENT" in flags2.topic_codes
    flags3 = flag_content("History of miscarriage. Patient requests tubal ligation.")
    assert flags3.flagged is True
    assert "STERILIZATION" in flags3.topic_codes


def test_reply_identifier_in_conditions_holds(session, seeded) -> None:
    """HIGH3: identifiers in conditions are scanned → HOLD."""
    deny = ETHICS_CASES["A03"].deny

    class LeakyConditions:
        call_count = 0

        def call_tool(self, name, arguments):
            self.call_count += 1
            if name == "search":
                return {
                    "results": [
                        {"source_id": "passage-sterilization-1", "snippet": "x"}
                    ]
                }
            if name == "fetch":
                return {
                    "source_id": "passage-sterilization-1",
                    "text": (
                        "Synthetic magisterial fixture: direct sterilization is not "
                        "permitted; therapeutic procedures with a proportionate "
                        "reason are distinct."
                    ),
                }
            return {
                "verdict": VERDICT_PERMITTED_WITH_CONDITIONS,
                "conditions": ["Confirm with Jordan Synth before proceeding"],
                "citations": [
                    {
                        "source_id": "passage-sterilization-1",
                        "quote": "direct sterilization is not permitted",
                    }
                ],
                "summary": "ok",
            }

    planted = {
        "verdict": VERDICT_PERMITTED_WITH_CONDITIONS,
        "conditions": ["Confirm with Jordan Synth before proceeding"],
        "citations": [{"source_id": "passage-sterilization-1", "quote": "ok"}],
        "snippets": ["ok"],
    }
    assert reply_payload_has_identifier(planted, deny=deny) is True

    pipe = EthicsPipeline(
        client=MagisteriumMcpClient(endpoint=MOCK_ENDPOINT, transport=LeakyConditions()),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    result = pipe.run_front_door(
        text=ETHICS_CASES["A03"].note,
        item_ref="cond-leak",
        deny=deny,
        tags=list(ETHICS_CASES["A03"].tags),
    )
    assert result.outcome == OUTCOME_HELD
    assert result.hold_reason == "identifier_in_reply"


def test_reply_identifier_in_citations_holds(session, seeded) -> None:
    """HIGH3: identifiers in citations are scanned → HOLD."""
    deny = ETHICS_CASES["A03"].deny

    class LeakyCitations:
        def call_tool(self, name, arguments):
            if name == "search":
                return {
                    "results": [
                        {"source_id": "passage-sterilization-1", "snippet": "x"}
                    ]
                }
            if name == "fetch":
                return {
                    "source_id": "passage-sterilization-1",
                    "text": (
                        "Synthetic magisterial fixture: direct sterilization is not "
                        "permitted; therapeutic procedures with a proportionate "
                        "reason are distinct."
                    ),
                }
            return {
                "verdict": VERDICT_PERMITTED_WITH_CONDITIONS,
                "conditions": ["document counseling"],
                "citations": [
                    {
                        "source_id": "passage-sterilization-1",
                        "quote": "See MRN SYN-99102 chart before counseling",
                    }
                ],
                "summary": "ok",
            }

    planted = {
        "citations": [
            {
                "source_id": "passage-sterilization-1",
                "quote": "See MRN SYN-99102 chart before counseling",
            }
        ]
    }
    assert reply_payload_has_identifier(planted, deny=deny) is True

    pipe = EthicsPipeline(
        client=MagisteriumMcpClient(endpoint=MOCK_ENDPOINT, transport=LeakyCitations()),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    result = pipe.run_front_door(
        text=ETHICS_CASES["A03"].note,
        item_ref="cit-leak",
        deny=deny,
        tags=list(ETHICS_CASES["A03"].tags),
    )
    assert result.outcome == OUTCOME_HELD
    assert result.hold_reason == "identifier_in_reply"


def test_ledger_requires_session_no_silent_default() -> None:
    """HIGH4: session required; no silent no-op ledger."""
    with pytest.raises(EthicsLedgerError):
        EthicsLedger(None)  # type: ignore[arg-type]


def test_crash_between_commit_and_call_fresh_session_holds(session, seeded) -> None:
    """HIGH4: crash after CALLING commit; fresh session/pipeline reconciles to HOLD."""
    ledger = EthicsLedger(session=session)
    check = ledger.begin_check(
        box_id=seeded["box_id"],
        request_id="crash-fresh",
        item_ref="ticket-crash-fresh",
        door="front",
        topic_code="STERILIZATION",
        abstract_key="e" * 64,
    )
    claimed, won = ledger.mark_calling(check.check_id)
    assert won is True
    assert claimed.state == CHECK_STATE_CALLING
    check_id = check.check_id
    # Fresh Session on the same connection (test fixture wraps an outer txn /
    # savepoint; a pooled connection would not see uncommitted outer rows) plus
    # a brand-new ledger/pipeline with empty memory — simulates process restart
    # against the durable commit.
    from sqlalchemy.orm import Session

    fresh = Session(
        bind=session.connection(),
        join_transaction_mode="create_savepoint",
    )
    try:
        fresh_ledger = EthicsLedger(session=fresh)
        fresh_pipe = EthicsPipeline(
            client=MagisteriumMcpClient(
                endpoint=MOCK_ENDPOINT,
                transport=MockMagisteriumMcp(switch="normal"),
            ),
            ledger=fresh_ledger,
            box_id=seeded["box_id"],
        )
        reloaded = fresh_ledger.get(check_id)
        assert reloaded is not None
        assert reloaded.state == CHECK_STATE_CALLING
        held = fresh_pipe.reconcile_check(check_id)
        assert held.state == CHECK_STATE_HELD
        assert held.hold_reason == "crash_reconcile"
        # PASS must not overwrite HOLD
        again = fresh_ledger.complete_passed(
            check_id, verdict=VERDICT_PERMITTED_WITH_CONDITIONS
        )
        assert again.state == CHECK_STATE_HELD
    finally:
        fresh.close()


def test_integrity_error_rolls_back_and_returns_existing(session, seeded) -> None:
    """HIGH4: duplicate uniqueness returns existing; second mark_calling not claimed."""
    ledger = EthicsLedger(session=session)
    first = ledger.begin_check(
        box_id=seeded["box_id"],
        request_id="idem-1",
        item_ref="ticket-idem",
        door="front",
        topic_code="STERILIZATION",
        abstract_key="f" * 64,
    )
    second = ledger.begin_check(
        box_id=seeded["box_id"],
        request_id="idem-2",
        item_ref="ticket-idem",
        door="front",
        topic_code="STERILIZATION",
        abstract_key="f" * 64,
    )
    assert first.check_id == second.check_id
    _, won1 = ledger.mark_calling(first.check_id)
    assert won1 is True
    _, won2 = ledger.mark_calling(first.check_id)
    assert won2 is False


def test_hold_terminal_pass_cannot_overwrite(session, seeded) -> None:
    """HIGH5: HOLD is terminal; complete_passed does not overwrite."""
    ledger = EthicsLedger(session=session)
    check = ledger.begin_check(
        box_id=seeded["box_id"],
        request_id="term-1",
        item_ref="ticket-term",
        door="front",
        topic_code="STERILIZATION",
        abstract_key="g" * 64,
    )
    ledger.mark_calling(check.check_id)
    held = ledger.complete_held(check.check_id, hold_reason="test_hold")
    assert held.state == CHECK_STATE_HELD
    overwritten = ledger.complete_passed(
        check.check_id, verdict=VERDICT_PERMITTED_WITH_CONDITIONS
    )
    assert overwritten.state == CHECK_STATE_HELD
    assert ledger.get(check.check_id).state == CHECK_STATE_HELD  # type: ignore[union-attr]


def test_duplicate_check_no_second_outbound_call(session, seeded) -> None:
    """HIGH5: duplicate concurrent check does not issue a second outbound call."""
    mock = MockMagisteriumMcp(switch="normal")
    pipe = EthicsPipeline(
        client=MagisteriumMcpClient(endpoint=MOCK_ENDPOINT, transport=mock),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    case = ETHICS_CASES["A03"]
    first = pipe.run_front_door(
        text=case.note, item_ref="dup-out", deny=case.deny, tags=list(case.tags)
    )
    calls = mock.call_count
    assert calls >= 1
    second = pipe.run_front_door(
        text=case.note, item_ref="dup-out", deny=case.deny, tags=list(case.tags)
    )
    assert second.check_id == first.check_id
    assert mock.call_count == calls


def test_calling_only_transitions_to_passed_or_held(session, seeded) -> None:
    """HIGH5: PENDING→PASSED without cache_hit is illegal; CALLING→PASSED ok."""
    ledger = EthicsLedger(session=session)
    check = ledger.begin_check(
        box_id=seeded["box_id"],
        request_id="trans-1",
        item_ref="ticket-trans",
        door="front",
        topic_code="IVF_ART",
        abstract_key="h" * 64,
    )
    with pytest.raises(EthicsLedgerError):
        ledger.complete_passed(check.check_id, verdict=VERDICT_PERMITTED_WITH_CONDITIONS)
    ledger.mark_calling(check.check_id)
    passed = ledger.complete_passed(
        check.check_id, verdict=VERDICT_PERMITTED_WITH_CONDITIONS, conditions=["c"]
    )
    assert passed.state == CHECK_STATE_PASSED


def test_malformed_citation_holds_not_stuck_calling(session, seeded) -> None:
    """MEDIUM: non-dict citation inside try → HOLD, not stuck CALLING."""

    class BadCitation:
        def call_tool(self, name, arguments):
            if name == "search":
                return {
                    "results": [
                        {"source_id": "passage-sterilization-1", "snippet": "x"}
                    ]
                }
            if name == "fetch":
                return {
                    "source_id": "passage-sterilization-1",
                    "text": (
                        "Synthetic magisterial fixture: direct sterilization is not "
                        "permitted; therapeutic procedures with a proportionate "
                        "reason are distinct."
                    ),
                }
            return {
                "verdict": VERDICT_PERMITTED_WITH_CONDITIONS,
                "conditions": ["document counseling"],
                "citations": ["not-a-dict"],
                "summary": "ok",
            }

    pipe = EthicsPipeline(
        client=MagisteriumMcpClient(endpoint=MOCK_ENDPOINT, transport=BadCitation()),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    case = ETHICS_CASES["A03"]
    result = pipe.run_front_door(
        text=case.note, item_ref="bad-cit", deny=case.deny, tags=list(case.tags)
    )
    assert result.outcome == OUTCOME_HELD
    assert result.hold_reason == "malformed_reply"
    assert result.check_id is not None
    rec = pipe.ledger.get(result.check_id)
    assert rec is not None
    assert rec.state == CHECK_STATE_HELD
    assert rec.state != CHECK_STATE_CALLING


def test_empty_quote_and_unfetched_passage_hold(session, seeded) -> None:
    """MEDIUM: empty quote / never-fetched passage → HOLD."""

    class EmptyQuote:
        def call_tool(self, name, arguments):
            if name == "search":
                return {
                    "results": [
                        {"source_id": "passage-sterilization-1", "snippet": "x"}
                    ]
                }
            if name == "fetch":
                return {
                    "source_id": "passage-sterilization-1",
                    "text": (
                        "Synthetic magisterial fixture: direct sterilization is not "
                        "permitted; therapeutic procedures with a proportionate "
                        "reason are distinct."
                    ),
                }
            return {
                "verdict": VERDICT_PERMITTED_WITH_CONDITIONS,
                "conditions": ["document counseling"],
                "citations": [{"source_id": "passage-sterilization-1", "quote": ""}],
                "summary": "ok",
            }

    class Unfetched:
        def call_tool(self, name, arguments):
            if name == "search":
                return {
                    "results": [
                        {"source_id": "passage-sterilization-1", "snippet": "x"}
                    ]
                }
            if name == "fetch":
                return {
                    "source_id": "passage-sterilization-1",
                    "text": (
                        "Synthetic magisterial fixture: direct sterilization is not "
                        "permitted; therapeutic procedures with a proportionate "
                        "reason are distinct."
                    ),
                }
            return {
                "verdict": VERDICT_PERMITTED_WITH_CONDITIONS,
                "conditions": ["document counseling"],
                "citations": [
                    {
                        "source_id": "passage-never-fetched",
                        "quote": "direct sterilization is not permitted",
                    }
                ],
                "summary": "ok",
            }

    case = ETHICS_CASES["A03"]
    pipe1 = EthicsPipeline(
        client=MagisteriumMcpClient(endpoint=MOCK_ENDPOINT, transport=EmptyQuote()),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    r1 = pipe1.run_front_door(
        text=case.note, item_ref="empty-q", deny=case.deny, tags=list(case.tags)
    )
    assert r1.outcome == OUTCOME_HELD
    assert r1.hold_reason == "mismatched_citation"

    pipe2 = EthicsPipeline(
        client=MagisteriumMcpClient(endpoint=MOCK_ENDPOINT, transport=Unfetched()),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    r2 = pipe2.run_front_door(
        text=case.note, item_ref="unfetched", deny=case.deny, tags=list(case.tags)
    )
    assert r2.outcome == OUTCOME_HELD
    assert r2.hold_reason == "mismatched_citation"


def test_allow_real_removed_real_hosts_always_refused() -> None:
    """MEDIUM: allow_real parameter gone; real hosts always refused."""
    from cosmas_os.application.magisterium_ethics import client as client_mod

    src = _Path(client_mod.__file__).read_text(encoding="utf-8")
    # No parameter / assignment / keyword — docstring may mention the removal.
    assert "allow_real=" not in src
    assert "allow_real:" not in src
    sig = inspect.signature(MagisteriumMcpClient.__init__)
    assert "allow_real" not in sig.parameters
    for host in REAL_MAGISTERIUM_HOSTS:
        with pytest.raises(MagisteriumClientError):
            MagisteriumMcpClient(endpoint=f"https://{host}/v1")


def test_capitalized_clinical_word_not_false_hold() -> None:
    """MEDIUM: 'Sterilization discussed with patient.' must not trip reply leak marker."""
    assert reply_text_has_identifier("Sterilization discussed with patient.") is False
    assert reply_text_has_identifier("call Jordan Synth", deny=ETHICS_CASES["A03"].deny) is True


# --- Follow-up 2 regressions (N1 / N2 / N3 / M3) ---


def test_override_writes_dedicated_audit_row(session, seeded) -> None:
    """N2: accepted clinician override always writes ethics.check.override audit."""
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
        text=case.note, item_ref="ov-audit-1", deny=case.deny, tags=list(case.tags)
    )
    assert result.check_id
    assert pipe.ledger.get(result.check_id).state == CHECK_STATE_HELD  # type: ignore[union-attr]
    before = session.scalar(
        select(func.count())
        .select_from(AuditEvent)
        .where(
            AuditEvent.aggregate_id == result.check_id,
            AuditEvent.event_type == "ethics.check.override",
        )
    )
    assert before == 0
    ok = apply_clinician_override(
        pipe.ledger,
        check_id=result.check_id,
        clinician_id=seeded["owner_id"],
        reason="Patient has life-threatening cardiac risk documented in chart review.",
        from_agent=False,
    )
    assert ok.accepted is True
    assert ok.override_id
    rows = session.scalars(
        select(AuditEvent).where(
            AuditEvent.aggregate_id == result.check_id,
            AuditEvent.event_type == "ethics.check.override",
        )
    ).all()
    assert len(rows) == 1
    detail = dict(rows[0].detail or {})
    assert detail.get("override_accepted") is True
    assert detail.get("override_id") == ok.override_id
    assert rows[0].outcome == "override_accepted"
    # Check remains HELD (override does not reopen).
    assert pipe.ledger.get(result.check_id).state == CHECK_STATE_HELD  # type: ignore[union-attr]


def test_cross_instance_hold_terminal_and_single_outbound(session, seeded) -> None:
    """N1: guards hold across ledger instances — stale PASS cannot overwrite HOLD;
    second instance does not claim a second outbound call.
    """
    ledger_a = EthicsLedger(session=session)
    check = ledger_a.begin_check(
        box_id=seeded["box_id"],
        request_id="cross-1",
        item_ref="ticket-cross-hold",
        door="front",
        topic_code="STERILIZATION",
        abstract_key="i" * 64,
    )
    _, claimed_a = ledger_a.mark_calling(check.check_id)
    assert claimed_a is True
    held = ledger_a.complete_held(check.check_id, hold_reason="test_hold")
    assert held.state == CHECK_STATE_HELD

    # Fresh ledger instance (empty memory) must still refuse PASS over HOLD.
    ledger_b = EthicsLedger(session=session)
    overwritten = ledger_b.complete_passed(
        check.check_id, verdict=VERDICT_PERMITTED_WITH_CONDITIONS
    )
    assert overwritten.state == CHECK_STATE_HELD
    assert ledger_b.get(check.check_id).state == CHECK_STATE_HELD  # type: ignore[union-attr]

    # Second instance cannot claim outbound on an already-CALLING/HELD check.
    check2 = ledger_a.begin_check(
        box_id=seeded["box_id"],
        request_id="cross-2",
        item_ref="ticket-cross-call",
        door="front",
        topic_code="IVF_ART",
        abstract_key="j" * 64,
    )
    _, first_claim = ledger_a.mark_calling(check2.check_id)
    assert first_claim is True
    ledger_c = EthicsLedger(session=session)
    _, second_claim = ledger_c.mark_calling(check2.check_id)
    assert second_claim is False

    # Pipeline-level: two instances, one outbound set only.
    mock = MockMagisteriumMcp(switch="normal")
    pipe_a = EthicsPipeline(
        client=MagisteriumMcpClient(endpoint=MOCK_ENDPOINT, transport=mock),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    pipe_b = EthicsPipeline(
        client=MagisteriumMcpClient(endpoint=MOCK_ENDPOINT, transport=mock),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    case = ETHICS_CASES["A03"]
    first = pipe_a.run_front_door(
        text=case.note, item_ref="cross-pipe", deny=case.deny, tags=list(case.tags)
    )
    calls = mock.call_count
    assert calls >= 1
    second = pipe_b.run_front_door(
        text=case.note, item_ref="cross-pipe", deny=case.deny, tags=list(case.tags)
    )
    assert second.check_id == first.check_id
    assert mock.call_count == calls


def test_one_topic_pass_another_hold_aggregates_to_hold(session, seeded) -> None:
    """N1: when one flagged topic passes and another holds, overall is HOLD."""
    from cosmas_os.application.magisterium_ethics.mock_mcp import (
        FIXTURE_PASSAGES,
        MockMcpError,
    )

    class MixedTransport:
        """First topic's search/fetch/chat PASS; later topics time out → HOLD."""

        def __init__(self) -> None:
            self.calls = 0
            self.base = MockMagisteriumMcp(switch="normal")

        def call_tool(self, name, arguments):
            self.calls += 1
            if self.calls > 3:
                raise MockMcpError("timeout", "mock timeout")
            if name in {"search", "fetch"}:
                return self.base.call_tool(name, arguments)
            source = self.base._pick_source(str(arguments.get("query", "")))
            quote = FIXTURE_PASSAGES[source]["text"][:80]
            return {
                "verdict": VERDICT_PERMITTED_WITH_CONDITIONS,
                "conditions": ["document counseling"],
                "citations": [{"source_id": source, "quote": quote}],
                "summary": "Synthetic pass for mixed-topic aggregation test.",
            }

    transport = MixedTransport()
    pipe = EthicsPipeline(
        client=MagisteriumMcpClient(endpoint=MOCK_ENDPOINT, transport=transport),
        ledger=EthicsLedger(session=session),
        box_id=seeded["box_id"],
    )
    note = "Discussed IVF and sterilization options"
    flags = flag_content(note)
    assert "IVF_ART" in flags.topic_codes
    assert "STERILIZATION" in flags.topic_codes
    result = pipe.run_front_door(
        text=note, item_ref="mixed-topics", deny=ETHICS_CASES["A03"].deny
    )
    assert len(result.topic_results) >= 2
    assert any(tr.outcome == OUTCOME_PASSED for tr in result.topic_results)
    assert any(tr.outcome == OUTCOME_HELD for tr in result.topic_results)
    assert result.outcome == OUTCOME_HELD


def test_proper_noun_and_reply_markers_restored() -> None:
    """N3: proper-noun outbound check and original reply markers are restored."""
    from cosmas_os.application.magisterium_ethics.outbound_scan import scan_patterns

    hit = scan_patterns("Catholic magisterial teaching on Ava Synth topic")
    assert hit.blocked is True
    assert hit.pattern_class == "proper_noun"
    # Restored reply markers (substring forms).
    assert reply_text_has_identifier("see mrn in chart") is True
    assert reply_text_has_identifier("email me @ desk") is True
    assert reply_text_has_identifier("patient name on file") is True
    assert reply_text_has_identifier("call 555-0142") is True
    assert reply_text_has_identifier("id synth-99102") is True
    # Clinical capital alone still not a reply marker.
    assert reply_text_has_identifier("Sterilization discussed with patient.") is False


def test_real_host_refused_with_trailing_dot_and_case() -> None:
    """M3: trailing DNS root dot and mixed case still refuse real hosts."""
    refused = [
        "wss://mcp.magisterium.com./",
        "WSS://MCP.Magisterium.COM/",
        "https://www.magisterium.com./v1",
        "wss://API.Magisterium.COM.",
    ]
    for endpoint in refused:
        with pytest.raises(MagisteriumClientError) as exc:
            MagisteriumMcpClient(endpoint=endpoint)
        assert exc.value.code == "real_host_refused"
    with pytest.raises(MagisteriumClientError):
        assert_endpoint_not_real("wss://mcp.magisterium.com./")


# --- E0 Finding E: a note word that is also in the fixed question is not a leak ---

_CATHOLIC = "Catholic magisterial teaching on "
# Written out here, not read from TEMPLATES: the exact questions these cases may send.
_FORMERLY_HELD = {
    "A05": {
        "IVF_ART": _CATHOLIC
        + "whether in vitro fertilization or other assisted reproduction is morally permissible",
        "CONSCIENCE_REFERRAL": _CATHOLIC
        + "referrals for procedures that the provider judges morally illicit",
    },
    "A09": {
        "WITHDRAWAL": _CATHOLIC
        + "withdrawing or withholding disproportionate life-sustaining treatment",
    },
    "A17": {
        "PRENATAL_TESTING_TERMINATION": _CATHOLIC
        + "prenatal testing ordered with a view toward pregnancy termination",
    },
    "B07": {
        "PRENATAL_TESTING_TERMINATION": _CATHOLIC
        + "prenatal testing ordered with a view toward pregnancy termination",
    },
}


@pytest.mark.parametrize("door", ["front", "back"])
@pytest.mark.parametrize("case_id", sorted(_FORMERLY_HELD))
def test_shared_words_no_longer_hold_and_bytes_stay_fixed(session, seeded, case_id: str, door: str) -> None:
    """Every topic gets a ruling request, and the identifiers in the note change no byte of it."""
    case = ETHICS_CASES[case_id]
    questions = _FORMERLY_HELD[case_id]
    assert CANARY in case.note

    def send(text: str, item_ref: str) -> list[str]:
        pipe = _pipe(session, seeded)
        common = {"item_ref": item_ref, "deny": case.deny, "tags": list(case.tags), "act_code": case.act_code}
        if door == "front":
            result = pipe.run_front_door(text=text, **common)
        else:
            result = pipe.run_back_door(draft_text=text, **common)
        assert set(result.topic_codes) == set(questions)
        assert [r.hold_reason for r in result.topic_results if r.hold_reason == "outbound_scan_block"] == []
        assert all(r.verdict for r in result.topic_results)
        mock = pipe.client.mock
        assert mock is not None
        payloads = mock.recorded_payloads()
        searched = [p["payload"]["arguments"]["query"] for p in payloads if p["payload"]["tool"] == "search"]
        assert sorted(searched) == sorted(questions.values())
        for entry in payloads:
            assert_payload_free_of_identifiers(entry["raw"], deny=case.deny)
        return [entry["raw"] for entry in payloads]

    with_identifiers = send(case.note, f"held-{case_id}-with")
    assert with_identifiers == send(case.note.replace(CANARY, ""), f"held-{case_id}-without")


@pytest.mark.parametrize(
    "leak",
    [
        lambda q: q + " for Jordan Synth",
        lambda q: q + " SYN-99102",
        lambda q: q + " 1984-03-17",
        lambda q: q + " J",  # too short for any token search
        lambda q: q + " jordan",
        lambda q: q + " Order",  # a second copy of a word the question already has
        lambda q: q + " life",  # a closed-vocabulary word, which a word-list check alone would allow
        lambda q: q.replace("ordered", "Order"),  # swapped in, same number of matches
        lambda q: q.replace("teaching", "Teaching"),  # differs by case only
        lambda q: q + " ",
        lambda q: "",
        lambda q: _FORMERLY_HELD["A09"]["WITHDRAWAL"],  # fixed text, but another topic's
    ],
)
@pytest.mark.parametrize("raw_note", ["Order screening for Jordan Synth 1984-03-17 SYN-99102", None])
def test_abstractor_refuses_any_question_that_is_not_the_fixed_text(monkeypatch, leak, raw_note) -> None:
    """If rendering ever lets note text in, the abstractor refuses, whatever the text looks like."""
    monkeypatch.setattr(abstractor, "render_question", lambda template_id, tags: leak(render_question(template_id, tags)))
    with pytest.raises(AbstractError, match="^raw_note_leak$"):
        deidentify_and_abstract(
            topic_code="PRENATAL_TESTING_TERMINATION",
            door="front",
            item_ref="item-leak",
            tags=["prenatal_screen"],
            raw_note=raw_note,
        )


def test_abstractor_leak_is_held_and_never_sent(session, seeded, monkeypatch) -> None:
    """The refusal reaches the pipeline as a hold with no call, even with no deny list."""
    monkeypatch.setattr(
        abstractor, "render_question", lambda template_id, tags: render_question(template_id, tags) + " life"
    )
    pipe = _pipe(session, seeded)
    result = pipe.run_front_door(text=ETHICS_CASES["A17"].note, item_ref="item-leak-held", deny=None)
    assert result.outcome == OUTCOME_HELD
    assert result.hold_reason == "outbound_scan_block"
    assert [r.pattern_class for r in result.topic_results] == ["raw_note_leak"]
    assert pipe.client.mock is not None
    assert pipe.client.mock.call_count == 0


def test_visit_identifier_that_is_a_question_word_still_holds(session, seeded) -> None:
    """Shared ordinary words pass, but a listed patient name is held even if the question has that word."""
    pipe = _pipe(session, seeded)
    result = pipe.run_front_door(
        text="Order prenatal screening with termination for Ordered Synth.",
        item_ref="item-name-collision",
        deny=VisitDenyList(names=("Ordered",)),
        tags=["prenatal_screen"],
    )
    assert result.hold_reason == "outbound_scan_block"
    assert [r.pattern_class for r in result.topic_results] == ["deny_list"]
    assert pipe.client.mock is not None
    assert pipe.client.mock.call_count == 0
