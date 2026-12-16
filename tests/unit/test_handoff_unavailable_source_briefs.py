"""Handoff list briefs for unavailable selected connector sources.

A missing kind in UNAVAILABLE_SOURCE_BRIEFS KeyErrors during handoff listing and
returns 500 for the workspace. Keep every selectable connector covered.
"""

import pytest

from cosmas_os.application import handoffs
from cosmas_os.application.selected_connector_sources import SOURCE_STATE_FIELDS


def test_unavailable_source_briefs_cover_every_selected_connector_kind():
    missing = sorted(set(SOURCE_STATE_FIELDS) - set(handoffs.UNAVAILABLE_SOURCE_BRIEFS))
    assert missing == [], f"handoff unavailable briefs missing kinds: {missing}"


def test_microsoft_calendar_unavailable_brief_returns_outlook_message_without_keyerror():
    # The handoff list indexes UNAVAILABLE_SOURCE_BRIEFS[original.kind] when
    # validate_selected_source raises. microsoft_calendar was missing and 500'd.
    brief = handoffs.UNAVAILABLE_SOURCE_BRIEFS["microsoft_calendar"]
    assert brief == (
        "The selected Outlook calendar summary is unavailable. "
        "Load and review a fresh summary before using this draft."
    )
    assert brief != handoffs.UNAVAILABLE_SOURCE_BRIEFS["google_calendar"]


@pytest.mark.parametrize("kind", sorted(SOURCE_STATE_FIELDS))
def test_each_selected_connector_kind_indexes_an_unavailable_brief(kind):
    brief = handoffs.UNAVAILABLE_SOURCE_BRIEFS[kind]
    assert isinstance(brief, str) and brief.strip()
    assert "unavailable" in brief.lower()
