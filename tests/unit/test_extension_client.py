"""The normal backend CI command exercises the isolated extension tests/build."""
import base64
import json
import os
import subprocess
from html.parser import HTMLParser
from pathlib import Path

from cosmas_os.extension_local_profile import API_ORIGIN, EXTENSION_ID, EXTENSION_ORIGIN

ROOT = Path(__file__).resolve().parents[2]


def test_extension_worker_fences_and_unconfigured_bundle():
    client = ROOT / "clients" / "extension"
    env = {name: value for name, value in os.environ.items() if not name.startswith("COSMABOT_EXTENSION_")}
    env.update(COSMABOT_EXTENSION_CLERK_PUBLISHABLE_KEY="_".join(["pk", "test",
        base64.b64encode(b"invented-extension.clerk.accounts.dev$").decode()]),
        COSMABOT_EXTENSION_CLERK_ISSUER="https://invented-extension.clerk.accounts.dev",
        COSMABOT_EXTENSION_CLERK_ORGANIZATION_ID="org_invented")
    # G1 spine flag, on side: only the exact "1" turns it on in the shipped bundle audit.
    flagged = subprocess.run(["node", "build.mjs", "--unconfigured"], cwd=client, capture_output=True, text=True,
                             env={**env, "COSMABOT_EXTENSION_DESKTOP_PAIRING_ENABLED": "1"}, timeout=120)
    assert flagged.returncode == 0, flagged.stdout + flagged.stderr
    assert json.loads((client / "dist" / "bundle-audit.json").read_text())["desktopPairing"] is True
    for argv in [["node", "--test", "test/fences.test.mjs"], ["node", "build.mjs"],
                 ["node", "build.mjs", "--unconfigured"]]:
        result = subprocess.run(argv, cwd=client, env=env, capture_output=True, text=True, timeout=120)
        assert result.returncode == 0, result.stdout + result.stderr
    profile = json.loads((client / "local-profile.json").read_text())
    assert profile["extensionId"] == EXTENSION_ID
    assert profile["extensionOrigin"] == EXTENSION_ORIGIN
    assert profile["apiOrigin"] == API_ORIGIN
    manifest = json.loads((client / "dist" / "manifest.json").read_text())
    for file in [manifest["background"]["service_worker"], "panel.js", "content.js"]:
        assert (client / "dist" / file).is_file()
    assert "https:" not in manifest["content_security_policy"]["extension_pages"]
    audit = json.loads((client / "dist" / "bundle-audit.json").read_text())
    assert audit["externalImports"] == []
    # Off side: the CI build env carries no COSMABOT_EXTENSION_DESKTOP_PAIRING_ENABLED.
    assert audit["desktopPairing"] is False
    assert any("@clerk/clerk-js" in name and ".no-rhc." in name for name in audit["inputs"])


def test_synthetic_fill_contract_matches_browser_fixture():
    from cosmas_os.application.fill_ticket.ledger_adapter import (
        BROWSER_FIXTURE_ENCOUNTER,
        BROWSER_FIXTURE_FIELDS,
    )

    client = ROOT / "clients" / "extension"
    result = subprocess.run(["node", "--input-type=module", "-e", """
        import {FIXTURE_FIELDS, FIXTURE_PATIENT, FIXTURE_VISIT, FIXTURE_ENCOUNTER, FIXTURE_PATH}
          from './src/executor/fill.mjs';
        console.log(JSON.stringify({
          fields: Object.fromEntries(Object.entries(FIXTURE_FIELDS)
            .map(([slot, {target, verb}]) => [slot, [target, verb]])),
          encounter: {patient_id: FIXTURE_PATIENT, visit_id: FIXTURE_VISIT, encounter_id: FIXTURE_ENCOUNTER},
          fixture: FIXTURE_PATH
        }));
    """], cwd=client, check=True, capture_output=True, text=True, timeout=30)
    contract = json.loads(result.stdout)
    assert contract["fields"] == {slot: list(spec) for slot, spec in BROWSER_FIXTURE_FIELDS.items()}
    assert contract["encounter"] == BROWSER_FIXTURE_ENCOUNTER
    fixture = (client / contract["fixture"].removeprefix("/")).read_text()
    class FixtureLabels(HTMLParser):
        in_label = False
        labels: list[str]

        def __init__(self):
            super().__init__()
            self.labels = []

        def handle_starttag(self, tag, attrs):
            if tag == "label":
                self.in_label = True
                self.labels.append("")
            if tag == "select":
                assert not self.in_label, "The select options would become part of the approved label"
                assert ("id", "category") in attrs

        def handle_data(self, data):
            if self.in_label:
                self.labels[-1] += data

        def handle_endtag(self, tag):
            if tag == "label":
                self.in_label = False

    parser = FixtureLabels()
    parser.feed(fixture)
    assert [label.strip() for label in parser.labels] == [spec[0] for spec in BROWSER_FIXTURE_FIELDS.values()]
    assert '<label for="category">Category</label>' in fixture
    for slot in BROWSER_FIXTURE_FIELDS:
        assert fixture.count(f'data-slot="{slot}"') == 1
    subprocess.run(["node", "build.mjs", "--unconfigured"], cwd=client, check=True, capture_output=True, timeout=60)
    assert (client / "dist" / contract["fixture"].removeprefix("/")).read_text() == fixture
    assert (client / "dist" / "fill-fixture.js").is_file()
