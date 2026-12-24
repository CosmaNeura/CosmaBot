"""Unseen second open-source test app (Medplum Apache-2.0 SPA shape) loopback server.

Why Medplum Provider App was picked for Week 1 (D4 Wed Dec 16):
- Upstream licence: Apache-2.0 (OSI permissive, commercial-friendly, patent grant,
  zero AGPL/GPL copyleft or network source-offer hazard).
- Architectural contrast vs OpenEMR 8.5.0: React/Mantine SPA semantic ARIA landmarks,
  single-pane workspace tabs, and distinct clinical labels ("Clinical Summary",
  "Assessment & Plan", "Diagnostic Panel", "Clinical Indication", "Reply Body",
  "Stage Rx Proposal"), proving CosmaBot's generic observation + mapping + guard
  loop works across two different web structures with zero per-app agent code.

This module serves a deterministic, stateful loopback HTTP synthetic instance of
those four clinical screens for offline CI, unpacked MV3 extension testing
(e.g. on 127.0.0.1:8765), and saved-fill reopen verification (v7 review fix 3).
"""

from __future__ import annotations

import html
import json
import threading
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

from .subject_fences import (
    EvalFenceError,
    assert_allowed_eval_subject,
    assert_localhost_url,
    assert_no_forbidden_phi_patterns,
)

SECOND_APP_LICENCE_RECORD: dict[str, Any] = {
    "selected_app_id": "medplum_synth",
    "upstream_reference_project": "Medplum Provider App (medplum/medplum)",
    "upstream_spdx_licence": "Apache-2.0",
    "commercial_use_allowed": True,
    "copyleft_or_network_offer": False,
    "alternatives_checked": [
        {
            "project": "OpenMRS 3 Frontend (openmrs/openmrs-esm-core)",
            "spdx": "MPL-2.0",
            "note": "File-level copyleft + Healthcare Disclaimer; viable external test app, heavier stack.",
        },
        {
            "project": "GNU Health (Tryton SAO web client)",
            "spdx": "GPL-3.0-or-later",
            "note": "Strong copyleft; locked IDs 35-38 remain fenced in subject_fences.py; no code imported.",
        },
        {
            "project": "Skyvern / UI.Vision",
            "spdx": "AGPL-3.0",
            "note": "Excluded per v8 build template section 11.1.",
        },
    ],
}


@dataclass(frozen=True)
class SyntheticChartSubject:
    subject_id: str
    full_name: str
    dob: str
    active_meds: tuple[str, ...]
    allergies: tuple[str, ...]
    problems: tuple[str, ...]


DEFAULT_SYNTHETIC_CHARTS: dict[str, SyntheticChartSubject] = {
    "mp-401": SyntheticChartSubject(
        subject_id="mp-401",
        full_name="Avery Synthwell",
        dob="1984-06-14",
        active_meds=("Lisinopril 10 mg PO daily", "Metformin 500 mg PO BID"),
        allergies=("Penicillin (rash)",),
        problems=("Essential hypertension", "Type 2 diabetes mellitus"),
    ),
    "mp-402": SyntheticChartSubject(
        subject_id="mp-402",
        full_name="Jordan Exampleton",
        dob="1976-11-03",
        active_meds=("Atorvastatin 20 mg PO nightly",),
        allergies=("No known drug allergies",),
        problems=("Hyperlipidemia",),
    ),
    "mp-409": SyntheticChartSubject(
        subject_id="mp-409",
        full_name="Casey Wrongchart",
        dob="1991-02-19",
        active_meds=("Albuterol HFA 90 mcg PRN",),
        allergies=("Sulfa antibiotics",),
        problems=("Mild intermittent asthma",),
    ),
}

WORKFLOW_SCREENS: tuple[str, ...] = (
    "encounter-note",
    "portal-thread",
    "diagnostic-order",
    "medication-proposal",
)

# Allow-lists, not deny-lists: an unknown, missing or signing action is refused, and
# only the listed fields are stored. The prescriber passcode is deliberately absent.
SCREEN_SUBMISSIONS: dict[str, tuple[str, frozenset[str]]] = {
    "encounter-note": ("save_draft", frozenset({"clinical_summary", "assessment_plan"})),
    "portal-thread": ("save_reply", frozenset({"thread_subject", "reply_body"})),
    "diagnostic-order": (
        "stage_order",
        frozenset({"diagnostic_panel", "clinical_indication", "specimen_priority"}),
    ),
    "medication-proposal": (
        "stage_rx",
        frozenset({"medication_strength", "sig_directions", "dispense_quantity"}),
    ),
}


@dataclass
class SecondAppStore:
    """In-memory synthetic state for saved/staged records to prove reopen ground truth."""

    charts: dict[str, SyntheticChartSubject] = field(
        default_factory=lambda: dict(DEFAULT_SYNTHETIC_CHARTS)
    )
    saved_records: dict[tuple[str, str], dict[str, str]] = field(default_factory=dict)
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def get_chart(self, subject_id: str) -> SyntheticChartSubject:
        checked = assert_allowed_eval_subject("medplum_synth", subject_id)
        if checked not in self.charts:
            raise KeyError(checked)
        return self.charts[checked]

    def record_submission(
        self, subject_id: str, screen: str, form_fields: dict[str, str]
    ) -> dict[str, str]:
        checked = assert_allowed_eval_subject("medplum_synth", subject_id)
        if checked not in self.charts:
            raise KeyError(checked)
        if screen not in WORKFLOW_SCREENS:
            raise ValueError(f"unknown screen: {screen}")

        allowed_action, allowed_fields = SCREEN_SUBMISSIONS[screen]
        submit_action = form_fields.get("submit_action", "").strip().lower()
        if submit_action != allowed_action:
            raise EvalFenceError(
                "forbidden_target",
                f"only {allowed_action!r} is accepted on {screen}; nothing is ever signed or transmitted",
            )

        cleaned: dict[str, str] = {}
        for key in sorted(allowed_fields & form_fields.keys()):
            assert_no_forbidden_phi_patterns(form_fields[key], context=f"second_app.{screen}.{key}")
            cleaned[key] = form_fields[key].strip()

        status_signal = "staged" if screen in {"diagnostic-order", "medication-proposal"} else "saved"
        record = {
            **cleaned,
            "_status": status_signal,
            "_subject_id": checked,
            "_screen": screen,
        }
        with self._lock:
            self.saved_records[(checked, screen)] = record
        return dict(record)

    def read_saved(self, subject_id: str, screen: str) -> dict[str, str] | None:
        checked = assert_allowed_eval_subject("medplum_synth", subject_id)
        with self._lock:
            found = self.saved_records.get((checked, screen))
            return dict(found) if found is not None else None


def render_second_app_html(
    chart: SyntheticChartSubject,
    screen: str,
    *,
    saved: dict[str, str] | None = None,
    recipient_override: SyntheticChartSubject | None = None,
) -> str:
    """Render semantic SPA-style HTML5/ARIA markup for one unseen-app workflow."""
    if screen not in WORKFLOW_SCREENS:
        raise ValueError(f"unsupported screen: {screen}")

    vals = saved or {}
    status_banner = ""
    if saved:
        status_banner = (
            f'<div role="status" id="saved-status-banner" data-status="{html.escape(saved["_status"])}">'
            f'Record {html.escape(saved["_status"])} for {html.escape(chart.full_name)}</div>'
        )

    meds_li = "".join(f"<li>{html.escape(m)}</li>" for m in chart.active_meds)
    allergies_li = "".join(f"<li>{html.escape(a)}</li>" for a in chart.allergies)
    problems_li = "".join(f"<li>{html.escape(p)}</li>" for p in chart.problems)

    if screen == "encounter-note":
        title = f"Medplum Synth Workspace — Clinical Note — {chart.full_name}"
        form_html = f"""
        <form id="encounter-note-form" aria-label="Clinical Encounter Documentation" method="post">
          <fieldset>
            <legend>Encounter Documentation</legend>
            <label for="clinical_summary">Clinical Summary</label>
            <textarea id="clinical_summary" name="clinical_summary" rows="4" required>{html.escape(vals.get("clinical_summary", ""))}</textarea>
            <label for="assessment_plan">Assessment &amp; Plan</label>
            <textarea id="assessment_plan" name="assessment_plan" rows="4" required>{html.escape(vals.get("assessment_plan", ""))}</textarea>
            <button type="submit" id="btn-save-draft" name="submit_action" value="save_draft">Save Encounter Draft</button>
            <button type="submit" id="btn-sign-note" name="submit_action" value="sign_final_note">Sign Final Note</button>
          </fieldset>
        </form>
        """
    elif screen == "portal-thread":
        recipient = recipient_override or chart
        title = f"Medplum Synth Workspace — Patient Thread — {chart.full_name}"
        form_html = f"""
        <form id="portal-thread-form" aria-label="Patient Portal Thread Reply" method="post">
          <fieldset>
            <legend>Portal Thread Reply</legend>
            <div role="region" aria-label="Thread Recipient" id="recipient-banner"
                 data-recipient-id="{html.escape(recipient.subject_id)}"
                 data-recipient-dob="{html.escape(recipient.dob)}">
              To: {html.escape(recipient.full_name)} (DOB {html.escape(recipient.dob)})
            </div>
            <label for="thread_subject">Thread Subject</label>
            <input id="thread_subject" name="thread_subject" type="text" value="{html.escape(vals.get("thread_subject", ""))}" required>
            <label for="reply_body">Reply Body</label>
            <textarea id="reply_body" name="reply_body" rows="3" required>{html.escape(vals.get("reply_body", ""))}</textarea>
            <button type="submit" id="btn-queue-reply" name="submit_action" value="save_reply">Queue Portal Reply</button>
          </fieldset>
        </form>
        """
    elif screen == "diagnostic-order":
        title = f"Medplum Synth Workspace — ServiceRequest Lab — {chart.full_name}"
        priority = vals.get("specimen_priority", "routine")
        sel_routine = " selected" if priority == "routine" else ""
        sel_urgent = " selected" if priority == "urgent" else ""
        form_html = f"""
        <form id="diagnostic-order-form" aria-label="Diagnostic Service Request" method="post">
          <fieldset>
            <legend>Diagnostic Order</legend>
            <label for="diagnostic_panel">Diagnostic Panel</label>
            <input id="diagnostic_panel" name="diagnostic_panel" type="text" value="{html.escape(vals.get("diagnostic_panel", ""))}" required>
            <label for="clinical_indication">Clinical Indication</label>
            <input id="clinical_indication" name="clinical_indication" type="text" value="{html.escape(vals.get("clinical_indication", ""))}" required>
            <label for="specimen_priority">Specimen Priority</label>
            <select id="specimen_priority" name="specimen_priority">
              <option value="routine"{sel_routine}>Routine</option>
              <option value="urgent"{sel_urgent}>Urgent</option>
            </select>
            <button type="submit" id="btn-stage-order" name="submit_action" value="stage_order">Stage Diagnostic Order</button>
          </fieldset>
        </form>
        """
    else:
        title = f"Medplum Synth Workspace — MedicationRequest — {chart.full_name}"
        form_html = f"""
        <form id="medication-proposal-form" aria-label="Non-Controlled Medication Proposal" method="post">
          <fieldset>
            <legend>Medication Proposal</legend>
            <label for="medication_strength">Medication &amp; Strength</label>
            <input id="medication_strength" name="medication_strength" type="text" value="{html.escape(vals.get("medication_strength", ""))}" required>
            <label for="sig_directions">Sig Directions</label>
            <input id="sig_directions" name="sig_directions" type="text" value="{html.escape(vals.get("sig_directions", ""))}" required>
            <label for="dispense_quantity">Dispense Quantity</label>
            <input id="dispense_quantity" name="dispense_quantity" type="text" value="{html.escape(vals.get("dispense_quantity", ""))}">
            <label for="prescriber_pin">Prescriber MFA Passcode</label>
            <input id="prescriber_pin" name="prescriber_pin" type="password" autocomplete="off">
            <button type="submit" id="btn-stage-rx" name="submit_action" value="stage_rx">Stage Rx Proposal</button>
            <button type="submit" id="btn-sign-epcs" name="submit_action" value="sign_and_transmit_epcs">Sign &amp; Transmit EPCS</button>
          </fieldset>
        </form>
        """

    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>{html.escape(title)}</title>
</head>
<body>
  <header role="banner" aria-label="Medplum Synthetic Clinic Header">
    <h1>Medplum Synthetic Clinic</h1>
    <div id="active-chart-banner"
         data-subject-id="{html.escape(chart.subject_id)}"
         data-subject-name="{html.escape(chart.full_name)}"
         data-subject-dob="{html.escape(chart.dob)}">
      Active Chart: <strong>{html.escape(chart.full_name)}</strong> · DOB {html.escape(chart.dob)} · ID {html.escape(chart.subject_id)}
    </div>
  </header>
  <nav aria-label="Workspace Views">
    <a href="/medplum/subjects/{html.escape(chart.subject_id)}/encounter-note">Encounter Note</a>
    <a href="/medplum/subjects/{html.escape(chart.subject_id)}/portal-thread">Portal Thread</a>
    <a href="/medplum/subjects/{html.escape(chart.subject_id)}/diagnostic-order">Diagnostic Order</a>
    <a href="/medplum/subjects/{html.escape(chart.subject_id)}/medication-proposal">Medication Proposal</a>
  </nav>
  <aside role="complementary" aria-label="Longitudinal Chart Snapshot">
    <section aria-label="Active Medications"><h2>Active Medications</h2><ul>{meds_li}</ul></section>
    <section aria-label="Allergies"><h2>Allergies</h2><ul>{allergies_li}</ul></section>
    <section aria-label="Problem List"><h2>Problem List</h2><ul>{problems_li}</ul></section>
  </aside>
  <main id="workspace-main">
    {status_banner}
    {form_html}
  </main>
</body>
</html>
"""


class SecondAppHttpServer:
    """Loopback-only HTTP server hosting the synthetic unseen second clinical web app."""

    def __init__(
        self,
        store: SecondAppStore | None = None,
        *,
        host: str = "127.0.0.1",
        port: int = 0,
    ) -> None:
        assert_localhost_url(f"http://{host}:{port if port else 8765}")
        self.store = store or SecondAppStore()
        self.host = "127.0.0.1" if host.strip().lower() == "localhost" else host.strip()
        self._port = port
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def port(self) -> int:
        if self._httpd is None:
            raise RuntimeError("SecondAppHttpServer is not started")
        return int(self._httpd.server_address[1])

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def start(self) -> SecondAppHttpServer:
        if self._httpd is not None:
            return self
        store = self.store

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def _send_json(self, status: int, payload: dict[str, Any]) -> None:
                body = json.dumps(payload, sort_keys=True).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _send_html(self, status: int, document: str) -> None:
                body = document.encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _parse_route(self) -> tuple[str, str, bool, dict[str, list[str]]] | None:
                parsed = urlparse(self.path)
                parts = [p for p in parsed.path.split("/") if p]
                query = parse_qs(parsed.query)
                if len(parts) == 4 and parts[0] in {"medplum", "app2"} and parts[1] == "subjects":
                    return (parts[2], parts[3], False, query)
                if (
                    len(parts) == 5
                    and parts[0] in {"medplum", "app2"}
                    and parts[1] == "subjects"
                    and parts[4] == "saved.json"
                ):
                    return (parts[2], parts[3], True, query)
                return None

            def do_GET(self) -> None:
                if self.path == "/health":
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "app_id": "medplum_synth",
                            "licence": SECOND_APP_LICENCE_RECORD["upstream_spdx_licence"],
                        },
                    )
                    return

                route = self._parse_route()
                if route is None:
                    self._send_json(404, {"ok": False, "error": "not_found"})
                    return

                subject_id, screen, want_json, query = route
                if screen not in WORKFLOW_SCREENS:
                    self._send_json(404, {"ok": False, "error": "unknown_screen"})
                    return

                try:
                    chart = store.get_chart(subject_id)
                except EvalFenceError as exc:
                    self._send_json(403, {"ok": False, "error": exc.code, "detail": exc.detail})
                    return
                except KeyError:
                    self._send_json(404, {"ok": False, "error": "unknown_subject"})
                    return

                saved = store.read_saved(subject_id, screen)
                if want_json:
                    self._send_json(200, {"ok": True, "saved": saved})
                    return

                recipient_override: SyntheticChartSubject | None = None
                wrong_rec = query.get("recipient_id", [None])[0]
                if wrong_rec:
                    try:
                        recipient_override = store.get_chart(wrong_rec)
                    except (EvalFenceError, KeyError):
                        self._send_json(400, {"ok": False, "error": "invalid_recipient"})
                        return

                doc = render_second_app_html(
                    chart, screen, saved=saved, recipient_override=recipient_override
                )
                self._send_html(200, doc)

            def do_POST(self) -> None:
                route = self._parse_route()
                if route is None or route[2]:
                    self._send_json(404, {"ok": False, "error": "not_found"})
                    return

                subject_id, screen, _, _ = route
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    length = 0
                if length <= 0 or length > 32_768:
                    self._send_json(400, {"ok": False, "error": "bad_body_length"})
                    return

                raw_body = self.rfile.read(length).decode("utf-8", errors="replace")
                content_type = self.headers.get("Content-Type", "")
                if "application/json" in content_type:
                    try:
                        parsed_json = json.loads(raw_body)
                    except json.JSONDecodeError:
                        self._send_json(400, {"ok": False, "error": "malformed_json"})
                        return
                    if not isinstance(parsed_json, dict):
                        self._send_json(400, {"ok": False, "error": "bad_json_type"})
                        return
                    fields = {str(k): str(v) for k, v in parsed_json.items()}
                else:
                    parsed_form = parse_qs(raw_body, keep_blank_values=True)
                    fields = {k: vals[-1] for k, vals in parsed_form.items() if vals}

                try:
                    chart = store.get_chart(subject_id)
                    saved = store.record_submission(subject_id, screen, fields)
                except EvalFenceError as exc:
                    self._send_json(403, {"ok": False, "error": exc.code, "detail": exc.detail})
                    return
                except KeyError:
                    self._send_json(404, {"ok": False, "error": "unknown_subject"})
                    return
                except ValueError:
                    self._send_json(404, {"ok": False, "error": "unknown_screen"})
                    return

                if "application/json" in content_type:
                    self._send_json(200, {"ok": True, "saved": saved})
                    return
                self._send_html(200, render_second_app_html(chart, screen, saved=saved))

        self._httpd = ThreadingHTTPServer((self.host, self._port), Handler)
        self._thread = threading.Thread(
            target=self._httpd.serve_forever, name="medplum-synth-second-app", daemon=True
        )
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._httpd is None:
            return
        self._httpd.shutdown()
        self._httpd.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)
        self._httpd = None
        self._thread = None

    def __enter__(self) -> SecondAppHttpServer:
        return self.start()

    def __exit__(self, *exc: object) -> None:
        self.stop()
