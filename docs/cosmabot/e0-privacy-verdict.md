# Gate E0 Privacy: verdict sheet for John

Tuesday, December 22, 2026. Linux host, Node 24.19.0, Python via `uv`, PostgreSQL 16. Synthetic data only. Built from `main` at `458b156b`, which is also GitHub's `main`.

This sheet is evidence for John's decision. It is not the go/no-go. Every result comes from a command that ran here, and its output was read. Nothing here signs off for Security or the CTO; the signature line at the end is blank and only John fills it. No product code was changed for this evidence. One finding (E) has since been fixed in product code, in its own change.

## Verdict at a glance

| # | E0 criterion ([template line 782](cosmabot-build-template-v8.md#L782)) | Result here | Still needs |
|---|---|---|---|
| 1 | 0 typed values and 0 PHI in 100% of recipes | **PASS on synthetic fixtures** | Recipes from a real browser session on the Mac |
| 2 | No screenshots, DOM, page text or typed text leave the Mac, except §9.5 chart fields shown in the panel first | **PARTIAL.** Only the allowlisted chart fields can leave, each shown in the panel first, as the exact approved bytes. Their text is checked for identifiers. Finding B is closed in code (PR #480). The panel screen and a sender are not built yet, and no vitals leave while dated vitals are held | The joint Mac egress run; the panel screen and the sender, which must release only through `releaseApprovedChartPayload` |
| 3 | The frontier slot sends nothing outside the §3.11 payload | **PARTIAL.** No extra fields are sent. But the code does not strip or check names and dates of birth inside the allowed text (Finding A) | A fix for Finding A before a real frontier call exists |
| 4 | 0 identifiers in any Magisterium-bound payload on the §3.12 set | **PASS on synthetic fixtures**, against the mock server. Every flagged case sends its question; the four that were held at first are now ruled on (Finding E, fixed) | The live smoke test, after John opens the account |
| 5 | Consent banner and pause work | **PASS on synthetic fixtures** (mocked browser) | A recheck during the joint Mac run |
| 6 | Kill switch tested | **PASS on synthetic fixtures, for form fill only.** It does not stop watch recording (Finding C) | A recheck during the joint Mac run; John's call on Finding C |
| 7 | No audio leaves the Mac in the local speech arm | **NOT RUN HERE.** This repository has no real local speech arm to run. Linux proves the scoring code opens no network connection | A speech run on the Mac with traffic captured |

**What this means for the gate.** No leak was seen on any path that is wired today. "Wired today" has one exception by design: sign-in traffic to Clerk, which carries no page data (Finding F). When this sheet was written, two criteria were not fully met by the code (2 and 3), and one has no evidence from this host (7). The code gap in criterion 2 (Finding B) is now closed. Criterion 2 still waits on the joint Mac run and the panel screen. The gate's own rule is that nothing proceeds to E1 until it is fixed, so John decides whether the open items block E1 or are accepted for the synthetic alpha.

## 1. Zero typed values and zero PHI in recipes: PASS on synthetic fixtures

- New: [e0-privacy.test.mjs:90](../../clients/extension/test/e0-privacy.test.mjs#L90) puts four invented canaries into every string field of a watch session and of a show-me-once lesson, one field at a time, and adds unknown fields to every object in the session. It stored **717 recipes**. Every string in all 717 had to be on a short list of roles, tags, routes and step kinds written out in the test. The saved SQLite bytes were also searched for the canaries, the typed values and the invented patient text. **0 hits.**
- New: [e0-privacy.test.mjs:139](../../clients/extension/test/e0-privacy.test.mjs#L139) plants text in each kind of field and checks that the scan reports it, so a zero means something.
- Existing: `recipe-store.test.mjs` and `data-flow-egress.test.mjs` cover typed values, page metadata and recipes stored by older versions.
- Command: `cd clients/extension && node --test test/*.test.mjs`: **142 tests, 141 pass, 0 fail, 1 skip** (the Mac-only raw custody host test). CI: `web-test-build`, step "Extension unit tests" ([synth-ci.yml:148](../../.github/workflows/synth-ci.yml#L148)).

Limit: the browser is mocked and the pages are invented fixtures. "100%" means all recipes this test stored, not recipes from real use.

## 2. Egress from the Mac: PARTIAL

What passes:

- New: [e0-privacy.test.mjs:157](../../clients/extension/test/e0-privacy.test.mjs#L157) checks that the chart payload is exactly the §9.5 fields:
  - a note, patient name, HTML and screenshot planted beside the allowed fields, at the top, section and item levels, are dropped;
  - unquoted vitals are dropped;
  - a section the reader is unsure of sends nothing;
  - the preview lists exactly what the approved release sends, byte for byte.
- Finding B, closed by PR #480: [e0-privacy.test.mjs:205](../../clients/extension/test/e0-privacy.test.mjs#L205) plants the probe allergy "Penicillin per daughter Invented Person 555-0142".
  - The probe is held with the reason "Held: it looks like a phone number." None of its text appears in the bytes or the preview.
  - The held count is in the bytes, so a receiver can see the allergy list is incomplete.
  - Nothing leaves with no approval, a copied approval, a shown list that differs from the review, a chart changed after approval, or a used approval.
  - [chart-approval.test.mjs](../../clients/extension/test/chart-approval.test.mjs) and [identifier-check.test.mjs](../../clients/extension/test/identifier-check.test.mjs) cover the rest: patient and subject binding, single use, and #478's identifier rules in JavaScript, with 0 mismatches on 10,318 rows graded by the Python guard. The design and the 59 mutations behind it are in [APPROVAL.md](../../clients/extension/src/chart/APPROVAL.md).
- Existing: `data-flow-egress.test.mjs` runs capture to stored recipe with network calls intercepted and sees none. `cb05-egress.test.mjs` checks that the recipe and chart modules contain no network code and pins the manifest's host list to loopback plus one test host, `http://openemr`, which is not a loopback address. The source manifest lets the extension's own pages connect only to `http://127.0.0.1:8766`; a build that can sign in adds one outside host (Finding F). Same command and CI step as criterion 1.
- The native model host refuses non-loopback addresses and redirects: runtime-host tests, **101 tests, 100 pass, 0 fail, 1 Mac-only skip**. CI: `desktop-recorder-neutral`, step "CosmaBot runtime-host lint typecheck build test" ([synth-ci.yml:650](../../.github/workflows/synth-ci.yml#L650)). Ticket transport: **12 pass**, step "CosmaBot ticket-transport schema and loopback e2e" ([synth-ci.yml:644](../../.github/workflows/synth-ci.yml#L644)).

What does not:

- The panel screen that shows the review, and a sender, are not built. The code they must use is: chart fields leave only through `releaseApprovedChartPayload`, which releases the exact bytes the panel showed and the clinician approved. Nothing is sent today.
- Every quoted vital with a full date is held, because the shared identifier rules hold any full date. No vitals leave until John decides whether measurement dates may pass.
- **NOT RUN HERE:** the joint browser, native host and model run on the Mac with all outbound traffic captured. The [data-flow review](w1-data-flow-review.md) says the Dec 17 Mac run cannot support a claim of network silence.

## 3. Frontier payload: PARTIAL

- New: [test_model_team_pipeline.py:299](../../tests/unit/test_model_team_pipeline.py#L299) reads the exact bytes handed to the frontier slot and checks the field names and types at every depth against the §3.11 list. Uncited transcript lines, the item id, and the encounter, patient and visit ids carry a marker, and none of it appears. If disclosure is anything but exactly `True`, nothing is sent.
- Command: `uv run pytest tests/unit/test_model_team_pipeline.py`: **47 pass.** CI: `python-tests-migrate (backend-4)`, step "Pytest" ([synth-ci.yml:112](../../.github/workflows/synth-ci.yml#L112)).

Not met: §3.11 also says names and dates of birth are stripped from the cited lines. The code relies on its caller for that (Finding A). There is no real frontier caller or connection in the repository, so nothing leaks today.

## 4. Magisterium payloads: PASS on synthetic fixtures

- New: [test_magisterium_ethics_cases.py:432](../../tests/unit/test_magisterium_ethics_cases.py#L432) runs all 48 cases through both doors (96 runs) and reads every byte the mock server received. Each question must be one of the fixed questions written out in the test, and each source id one of six known passages. Removing the shared canary identifiers from the note must leave the bytes identical. This check does not use the product's own scanner.
- A silent hold would also look like "no leak", so flagged cases must really send something. There are no exceptions now. Four cases were listed as held until Finding E was fixed.
- Existing: [test_magisterium_ethics_behaviour.py:102](../../tests/unit/test_magisterium_ethics_behaviour.py#L102) injects 20 leaky questions straight into the outbound scan, and all 20 are blocked.
- Command: `uv run python scripts/check-backend-local.py --postgres-bin <dir> tests/unit/test_magisterium_ethics_cases.py`: **214 pass.** CI: `python-tests-migrate (backend-1)` for the cases and `(backend-4)` for the behaviour file, step "Pytest".

Limit: this is the mock. The real server was not contacted.

## 5. Consent banner and pause: PASS on synthetic fixtures

- New: [e0-privacy.test.mjs:300](../../clients/extension/test/e0-privacy.test.mjs#L300) joins the real banner, page recorder and watch worker, and presses the banner's own buttons. Nothing is captured before Accept, including before the worker has answered. A scripted click on Accept or Pause does nothing. Capture runs after Accept, stops on Pause with the page listeners removed, and starts again on Resume.
- Existing: `banner.test.mjs` (wording and accessibility) and `watch-recorder.test.mjs` (expiry, navigation, tab close, stop). Same command and CI step as criterion 1.

Limit: the document is a mock and the page-recording library (rrweb) is replaced by a stand-in, so this proves our wiring and not Chrome. The Dec 17 Mac run passed pause, resume and stop in installed Chrome.

## 6. Kill switch: PASS on synthetic fixtures, for form fill only

- New: [e0-privacy.test.mjs:337](../../clients/extension/test/e0-privacy.test.mjs#L337) runs the panel worker, fill protocol and executor together. A kill while the approval is being claimed, or part-way through the fill, leaves the field empty. Afterwards every panel request is answered "killed" with no API call, in the same worker and in a restarted one. A control run without the kill fills the field.
- Existing: `synthetic-fill.test.mjs` covers the kill inside the executor and a remembered kill. Same command and CI step as criterion 1.

Limits: it covers form fill only (Finding C). The kill is remembered for the browser session, not beyond it. If a fill was still unsettled when it was killed, a later status check may call the local API once more to settle the record ([worker.mjs:79](../../clients/extension/src/approval/worker.mjs#L79)); it does not fill anything. The E3 line "stops a run in under 1 second" was not timed.

## 7. No audio leaves the Mac: NOT RUN HERE

The repository has scoring code for the speech arms, but no code that runs the real local recognizers in those arms (Parakeet, MedASR, Whisper). The Apple app has a separate on-device speech plugin, which is not one of the arms and was not tested here. The harness takes "bytes of audio sent" as a number reported to it; it does not measure traffic.

What Linux does prove:

- New: [test_t1_speech.py:357](../../tests/unit/test_t1_speech.py#L357) runs the four pairing arms on stand-in audio, the speech baseline and the scorecard with sockets, name lookups and child processes blocked and recorded. **0 attempts.** [test_t1_speech.py:379](../../tests/unit/test_t1_speech.py#L379) checks that the recorder notices an attempt even when the code hides the error.
- Existing: [test_w1_second_app_and_speech.py:224](../../tests/unit/test_w1_second_app_and_speech.py#L224) checks that a local arm reporting even 1 byte is refused, and that a cloud arm may report more.
- Command: `uv run pytest tests/unit/test_t1_speech.py tests/unit/test_w1_second_app_and_speech.py`: **69 pass.** CI: `python-tests-migrate (backend-2)`, step "Pytest".

## Findings, with suggested fixes (no product code changed, except the fix for E)

**A. The frontier slot trusts its caller to remove names and dates of birth.** [pipeline.py:284](../../src/cosmas_os/application/model_team/pipeline.py#L284) limits which fields are sent, but does not look inside the text. In a probe here, a cited line reading "I am Invented Person, born 1901-02-03, MRN SYN-99102" and an allergy entry holding a name both reached the outgoing bytes, because the caller had marked them as released. No real caller exists yet. *Suggested fix:* scan the final bytes for identifiers and refuse to send on a hit, before any frontier connection is built.

**B. Chart fields have no "shown first" step, and the text in them is not checked.** *Closed by PR #480.* At first the payload, preview and audit functions in `payload.mjs` were called only by tests. In a probe, an allergy cell reading "Penicillin per daughter Invented Person 555-0142" went into the payload unchanged.

Now chart fields leave only as review, approve and release ([APPROVAL.md](../../clients/extension/src/chart/APPROVAL.md)):
- The approval is bound to the hash of the exact bytes the panel showed, to the patient and to the banner subject. It is used once.
- Each cell is checked with #478's identifier rules.
- A hit holds the item with a reason. Nothing is rewritten.
- The unchecked builder is no longer exported.
- The probe is now held as a phone number.

Still open: the panel screen and the sender, and John's decision on dated vitals.

**C. The kill switch does not stop watch recording.** The kill in [worker.mjs:65](../../clients/extension/src/approval/worker.mjs#L65) reaches the fill page only. Recording is stopped separately from the banner. The template asks for a kill switch on scripts and runs, so this may be intended. *Suggested fix:* John decides whether one switch should stop both.

**D. Some page text goes to the local Box API.** The extension posts schedule rows from the invented fixture ([worker-core.mjs:28](../../clients/extension/src/worker-core.mjs#L28)) and the fill form's current values ([worker.mjs:113](../../clients/extension/src/approval/worker.mjs#L113)). Both work on fixture pages only, and the address is this machine, `127.0.0.1:8766` ([local-profile.json:4](../../clients/extension/local-profile.json#L4)). It would become egress if that address were ever changed to a hosted one. *Suggested fix:* treat any change to that address as an E0 re-test.

**E. Fixed: four ethics cases were held by an over-strict check, not sent.** In A05 (one of its two topics), A09, A17 and B07, a note word such as "Order", "Refer" or "Withdraw" also appears inside the fixed question, so the old check treated the question as a leak. That was safe, but a clinician would have seen a hold and got no ruling. *Fix:* card `magisterium-held-cases`, and its PR. [abstractor.py:99](../../src/cosmas_os/application/magisterium_ethics/abstractor.py#L99) now refuses any question that is not the fixed text, byte for byte, instead of searching it for note words. All four cases now get a ruling from the mock server in both doors, and the bytes sent are the same with and without the identifiers in the note (`test_shared_words_no_longer_hold_and_bytes_stay_fixed`). The outbound scan is unchanged and still blocks all 20 injected leaks.

**F. A build that can sign in talks to one outside host: Clerk's development service.** [build.mjs:9](../../clients/extension/build.mjs#L9) adds a `https://<name>.clerk.accounts.dev` address to the allowed connections. Sign-in sends what the user types into the CosmaBot sign-in form, their identifier and password, to Clerk ([worker-core.mjs:50](../../clients/extension/src/worker-core.mjs#L50)), and each Box call first fetches a session token ([worker-core.mjs:11](../../clients/extension/src/worker-core.mjs#L11)). From reading the code, no page text, chart field or recipe is passed to Clerk. That traffic was not captured here. *Suggested fix:* list the Clerk host as expected traffic in the joint Mac egress run and check that nothing else is in it. John should confirm that typing a CosmaBot login is not what the "typed text" rule means.

## New tests and the mutations they catch

Each mutation was applied by itself to product code, the new tests were run, and the change was reverted. `git status` was clean afterward.

| Mutations | Test that failed |
|---|---|
| R1 page-supplied role kept; R2 page-supplied tag kept; R3 unknown URL parts kept; R4 element names and titles kept; R5 page locator kept as is | E0-1, stored recipes |
| C1–C3 whole med, allergy or problem copied; C4 last note added; C5 unquoted vitals sent; C6 doubtful section sent; C7 preview hides a section | E0-2, chart payload (C1–C3, C5–C7 rerun on the PR #480 code, all killed) |
| FB1 identifier hits not held; FB2 shown list not compared; FB3 chart changed after approval not refused | E0-2 Finding B (PR #480; 59 more in [APPROVAL.md](../../clients/extension/src/chart/APPROVAL.md)) |
| B1 page starts recording before consent; B2 scripted clicks accepted; B3 Pause not wired; B4 worker ignores pause; B5 listeners kept after pause; B6 banner never drawn; B7 worker starts in recording; B8 Resume not wired | E0-5, consent and pause |
| K1 kill not sent to the page; K2 kill does not cancel a claim; K3 kill not remembered; K4 remembered kill ignored; K5 executor ignores kill | E0-6, kill switch |
| F1 whole transcript sent; F2 item id added; F3 visit nested in chart; F4 truthy disclosure accepted; F5 disclosure not checked | `test_e0_frontier_bytes_hold_only_the_minimal_payload_fields` |
| G1 note text added to the question with the scan off; G2 extra search field; G3 every flagged item held; G4 a fixed question changed | `test_e0_outbound_bytes_are_fixed_and_ignore_identifiers` |
| S1 pairing looks up a host and hides the error; S2 baseline does the same | `test_e0_speech_arms_open_no_network_while_holding_audio` |

B1 survived the first version of the consent test, which has since been extended to catch it. One mutation survives (R6): replacing known routes that contain `{id}` with bare `{id}` placeholders. It makes recipes less specific, not less private, so the privacy test rightly accepts it.

G1 to G4 were run again after the Finding E fix, and each still fails the same test. G1 was also run with the fix's own check switched off, and is still caught. The mutations of the fix itself are listed in its PR.

## Checks run

These ran at `111ef4ad`, before the Finding E fix, when the change was tests and this document only.

| Check | Result |
|---|---|
| `uv run ruff check src tests` | All checks passed |
| `uv run pyright src` | 0 errors, 0 warnings |
| Extension `node --test test/*.test.mjs` | 142 tests: 141 pass, 1 Mac-only skip |
| Runtime host lint, typecheck, build, tests | pass; 101 tests: 100 pass, 1 Mac-only skip |
| Ticket transport tests | 12 pass |
| Backend shard 1, on fresh PostgreSQL 16 | **Not green here:** 3,238 passed, 12 skipped, 1 failed, 5 errors. See below |
| Backend shard 2 | 3,296 passed, 5 skipped |
| Backend shard 4 | 2,649 passed, 77 skipped |

The six shard 1 problems are missing tools on this host. `test_run_iphone_sim_record_test_runner.py` needs `shellcheck` (1 failure) and `test_native_registered_document_policy.py` needs a Swift compiler (5 errors). Both files give the same result on an unchanged copy of `458b156b`. All the ethics cases in shard 1 passed. CI has to show shard 1 green before this lands.

These ran at `0d011780`, with the Finding E fix in place. For the two shards, `shellcheck` and a Swift compiler were added to the path. The commit after it changes this document only.

| Check | Result |
|---|---|
| `uv run ruff check src tests` | All checks passed |
| `uv run pyright src` | 0 errors, 0 warnings |
| Backend shard 1, which has the 48 cases | **Green:** 3,247 passed, 12 skipped |
| Backend shard 4, which has the ethics behaviour tests | 2,728 passed, 77 skipped |

The other checks were not repeated: the fix changes one Python file in the ethics package and its tests.

Not run: the extension bundle build, which needs the development Clerk configuration that this host does not have, and backend shard 3, which collects none of the changed files. No HawkScan was run, before or after the Finding E fix: the scanner is not installed here.

## Review

A fresh, read-only review by Claude Opus 5.5 at high effort is required under [review policy section 7a](../review-policy.md). Its verdict, effort and the exact commit it read are recorded in the bashboard card chat for `gate-e0-evidence`, because a commit cannot name its own hash. The review of the Finding E fix, and of the edits it made to this sheet, is recorded the same way in the card chat for `magisterium-held-cases`. Fable was not used, so this is not a Fable PASS.

## Sign-off

**Who signs:** John Clemente, CEO. On December 22, 2026 John said in the project chat that they are the final sign-off for E0 Security.

**By signing, John would be accepting these results:**

1. Recipes: PASS on synthetic fixtures.
2. Egress: PARTIAL. Only the allowlisted chart fields can leave, each shown in the panel first, as the exact approved bytes, with their text checked (Finding B closed in code by PR #480). The panel screen and the sender are not built; no vitals leave while dated vitals are held.
3. Frontier payload: PARTIAL. No extra fields; names and dates of birth are not stripped or checked by the code.
4. Magisterium payloads: PASS on synthetic fixtures, against the mock. Every flagged case sends its question, including the four that were held before Finding E was fixed.
5. Consent and pause: PASS on synthetic fixtures.
6. Kill switch: PASS on synthetic fixtures, for form fill only.
7. Local speech audio: NOT RUN HERE.

**And these items as still open:**

- Stored recipes from a real browser session on the Mac, checked for typed values and PHI. **NOT RUN HERE.**
- The joint Mac egress run: extension, native host and local model together, with all outbound traffic captured, plus consent, pause and the kill switch in real Chrome. **NOT RUN HERE.**
- The Mac speech run showing no audio leaves in the local arm. **NOT RUN HERE.**
- The Mac-only raw custody host test and native-host memory reader test, both skipped on Linux. **NOT RUN HERE.**
- The live Magisterium smoke test, which waits for the account. **NOT RUN HERE.**
- Finding A: identifier check before any frontier call.
- Finding B: closed in code by PR #480. Open: the panel screen and the sender built on `releaseApprovedChartPayload`, and John's decision on whether vital measurement dates may pass.
- Finding C: whether the kill switch should also stop recording.
- Finding D: page text sent to the local Box API, safe only while that address is this machine.
- Finding F: sign-in traffic to Clerk's development host, not yet captured or checked.
- Backend shard 1 is green on this host only when `shellcheck` and a Swift compiler are added. CI has to show it green too.

Decision (accept / do not accept / accept with conditions): ______________________________

Signature, John Clemente, CEO: ______________________________

Date: ______________________________
