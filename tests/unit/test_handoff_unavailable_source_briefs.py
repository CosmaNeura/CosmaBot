"""Handoff list briefs for unavailable selected connector sources.

A missing kind in UNAVAILABLE_SOURCE_BRIEFS KeyErrors during handoff listing and
returns 500 for the workspace. Keep every selectable connector covered.
"""

from dataclasses import asdict
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from cosmas_os.application import (
    handoff_review,
    handoff_revision,
    handoffs,
    microsoft_calendar,
    model_work,
)
from cosmas_os.application.selected_connector_sources import SOURCE_STATE_FIELDS
from cosmas_os.application.workspace import WorkspaceError
from cosmas_os.ports.bot_capabilities import BotContext, SourcePassage


def test_unavailable_source_briefs_cover_every_selected_connector_kind():
    missing = sorted(set(SOURCE_STATE_FIELDS) - set(handoffs.UNAVAILABLE_SOURCE_BRIEFS))
    assert missing == [], f"handoff unavailable briefs missing kinds: {missing}"


@pytest.mark.parametrize("unavailable", [True, False], ids=["unavailable", "available"])
def test_handoff_list_reads_microsoft_calendar_source(monkeypatch, unavailable):
    workspace = SimpleNamespace(id="invented-workspace", box_id="invented-box", owner_id="invented-owner")
    source = SimpleNamespace(id="invented-source", kind="microsoft_calendar")
    handoff = SimpleNamespace(
        id="invented-handoff", origin_entry_id="invented-origin", recipient_role="scribe",
        recipient_agent_id="invented-agent", recipient_name="Test Scribe",
        brief="Draft from the invented calendar summary", context_revision=2,
    )
    now = datetime(2026, 1, 1, tzinfo=UTC)
    attempt = SimpleNamespace(
        id="invented-attempt", number=1, result_entry_id="invented-result",
        created_at=now, started_at=now, completed_at=now,
    )
    context = BotContext(
        workspace.id, 2, "chief", "Prepare a test draft", "brief",
        (SourcePassage(source.id, 1, "Test Outlook event", source.kind, "Invented calendar summary"),),
        (),
    )
    admission = SimpleNamespace(prepared_envelope={"context": asdict(context)})
    task_brief = {"summary": "Invented calendar task"}
    completion_evidence = {"sha256": "a" * 64, "summary": "Invented calendar result"}
    session = Mock()
    session.scalars.side_effect = [[handoff], [attempt]]
    session.scalar.return_value = admission
    session.get.return_value = source
    validate = Mock(
        return_value=source,
        side_effect=WorkspaceError("microsoft_calendar_source_unavailable") if unavailable else None,
    )
    monkeypatch.setattr(microsoft_calendar, "validate_selected_source", validate)
    monkeypatch.setattr(model_work, "now", lambda _session: now)
    monkeypatch.setattr(model_work, "attempt_state", lambda *_: ("completed", None, None))
    monkeypatch.setattr(handoffs.handoff_briefs, "projection", lambda *_: {
        "task_brief": task_brief, "completion_evidence": completion_evidence,
    })
    monkeypatch.setattr(handoff_review, "stored_review_for", lambda *_: None)
    monkeypatch.setattr(handoff_review, "review_status_for", lambda *_: None)
    monkeypatch.setattr(handoff_revision, "revision_for", lambda *_: {})
    monkeypatch.setattr(handoffs.team, "address_for_agent", lambda *_: "scribe")

    [row] = handoffs.read(session, workspace, 3)

    validate.assert_called_once_with(session, workspace, source.id)
    assert row["id"] == handoff.id
    assert row["result_sha256"] == completion_evidence["sha256"]
    if unavailable:
        assert row["brief"] == (
            "The selected Outlook calendar summary is unavailable. "
            "Load and review a fresh summary before using this draft."
        )
        assert row["task_brief_unavailable"] is True
        assert "task_brief" not in row
        assert "completion_evidence" not in row
    else:
        assert row["brief"] == handoff.brief
        assert "task_brief_unavailable" not in row
        assert row["task_brief"] == task_brief
        assert row["completion_evidence"] == completion_evidence


@pytest.mark.parametrize("kind", sorted(SOURCE_STATE_FIELDS))
def test_each_selected_connector_kind_indexes_an_unavailable_brief(kind):
    brief = handoffs.UNAVAILABLE_SOURCE_BRIEFS[kind]
    assert isinstance(brief, str) and brief.strip()
    assert "unavailable" in brief.lower()
