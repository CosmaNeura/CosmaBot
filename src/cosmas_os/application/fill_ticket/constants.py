"""Wire constants for CosmaBot fill-ticket producer + ledger adapter (CB-08).

Browser fill is an operation adapter on the existing F-8 approval ledger
(docs/cosmabot/cosmabot-build-template-v8.md, v7 review fixes 2 and 5).
This module is not wired to live user flows.
"""

from __future__ import annotations

FILL_TICKET_SCHEMA_VERSION: int = 1
ADAPTER: str = "cosmabot_browser_fill"
LANE: str = "browser_fill"
ACTION: str = "browser_fill.apply_approved_fields"
CHANNEL: str = "local_synthetic_fill"
POLICY_VERSION: str = "cosmabot-fill-ticket-v1"
CHARTER_VERSION: str = "human-selected-v1"
CONFIG_VERSION: str = "local-only-v1"

# Crash between attempt-record and side effect: RUNNING past this lease is
# recovered through reconcile (lookup + mark), never blind re-dispatch.
RUNNING_LEASE_SECONDS: int = 30

# Chart-read patient/visit binding error codes reused for page-read guards.
# Keep these aligned with application/ehr_reads.py refusal names.
BINDING_PATIENT_CHANGED = "ehr_read_patient_changed"
BINDING_APPOINTMENT_CHANGED = "ehr_read_appointment_changed"
BINDING_RECORD_UNAVAILABLE = "ehr_read_record_unavailable"
BINDING_NOT_OBSERVED = "ehr_read_not_observed"
BINDING_MISMATCH = "fill_ticket_binding_mismatch"
