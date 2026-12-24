# Chart fields: approval and identifier check (gate E0 finding B)

Chart fields leave the laptop only as the exact bytes the clinician saw and approved. Cell text is
checked for identifiers first. There is still no sender: nothing here makes a network call, uses a
`chrome.*` API, or adds a host or permission. The field list is the fixed one in v8 §9.5.

## How it works

1. `prepareChartFieldReview(readChart(doc), {quotedVitalKinds, subject})` builds the fixed field list:
   meds with a dose, allergies, problems, and only the vitals the note quotes. It checks every cell with
   `identifiers.mjs`. An item with a hit is **held**: it stays out of the bytes, and `review.held` lists
   it with its section, index, field, kind and a plain reason ("Held: it looks like a phone number.").
   Nothing is rewritten. The bytes end with `"held":{"meds":n,…}`, so a receiver can see that a list
   is incomplete, and the hash covers those counts. `subject` comes from
   `chartSubjectFromBanner(readPatientBanner(doc))`. It is used for the one check and never stored. It
   must be the patient on screen: its name, DOB and PID must give the chart read's patient-guard token
   (`patientGuardTokenFor`, the one place that token is built), or the review is refused
   `subject-mismatch`. A held entry's `index` is the item's row in the chart, counting rows that never
   reach the payload (a med with no dose, an unquoted vital).
2. `approveChartFieldReview(review, {shownSections})` takes the document the panel rendered,
   canonicalises it itself, and refuses unless the result equals the review's bytes. An edited,
   missing, reordered or extra row, an extra field or a changed held count is refused.
3. `releaseApprovedChartPayload(approval, {chartRead, quotedVitalKinds, subject})` is the only way to
   outgoing bytes. It needs a fresh chart read. It refuses `patient-changed` (patient-guard token),
   `subject-changed` (banner subject fingerprint) and `stale` (rebuilt bytes have another hash). An
   approval is used up by the first release attempt, whether it succeeds or is refused. One review may
   be approved more than once; each approval releases once (one tap, one release).

Reviews and approvals live in module-private WeakMaps. A copied or hand-made object is refused. They
do not cross realms: an approval made in the side panel cannot be released in the service worker
through `chrome.runtime` messaging. Release has to run in the same page as the approval. The one-tap
itself belongs to the future panel; this module only binds what the tap approves.

## The identifier rules are #478's, not a second set

`identifier-rules.generated.mjs` is written by `scripts/export-identifier-rules.py` from the frontier
guard (`src/cosmas_os/application/model_team/frontier_guard.py`, PR #478 at 35c5b73c, file blob
41ddc4c9). `identifiers.mjs` translates Python regex syntax for JavaScript and ports the guard's few
lines of procedure:

- `\w`, `\W` and `\b` are Unicode, as in Python.
- `(?i:…)` becomes explicit case classes, because the extension targets chrome120 and inline modifiers
  need Chrome 125.
- Atomic groups are emulated as `(?=(?<n>X))\k<n>`.
- Unknown syntax throws. Every cell is then held as `error`.

It keeps the guard's refuse-when-unsure stance, for example holding 3 or more number groups before a
dose. It also inherits the guard's known limits, listed in its docstring.

`src/recipes/strip.mjs` is not extended. It is a redactor: it rewrites text to placeholders and
default-denies every word not on its allowlist, so every drug name would become `[TEXT]`. Finding B
needs refuse-not-rewrite, with drug names kept. This is a deliberate exception to the brief's
"extend, don't add a second set", flagged to the owner.

**Parity.** `scripts/export-identifier-cases.py` grades #478's own test texts with the Python guard. It
writes `test/fixtures/identifier-parity-cases.json`: 10,318 rows across 34 subjects. A row is left out
only when its kind depends on Python's set order. The JS check must give every row the same answer, in
`test/identifier-check.test.mjs`, run by CI job `web-test-build` (`pnpm test`). A run of the full
untrimmed set (50,818 rows) on this host on 24 Dec 2026 gave 0 mismatches. That run used `PYTHONPATH`
on a checkout of `origin/work/e0-egress-guards`.

#478 is now on main (merged in a84f6fc1). Both scripts reproduce the committed files byte for byte. Two Python tests are still to add:
- `tests/unit/test_frontier_guard_js_parity.py`: rerun `export-identifier-rules.py` and diff the result
  against `identifier-rules.generated.mjs`, then re-grade every row of `identifier-parity-cases.json`
  with `refusal`.
- Bring the two scripts under ruff. They import the guard, so they can only run once #478 is on main.

## Behaviour to know

- **Every quoted vital that has a full date is held** (`date`), because the shared rules hold any full
  date. On the synthetic charts, every vital row has a date, so no vitals leave today. Exempting
  measurement dates would change the shared rules in both languages, so it is an owner decision.
- Whole items are held, not single cells. A med sent without its dose, or an allergy without its
  substance, would be a rewrite.
- A null cell stays null. Any other non-text value is held as `unreadable`, and so is a cell over
  2,000 characters. Python has no length cap; here JS is the stricter of the two.
- No usable subject means no review. That covers no banner name, a name made only of suffixes, no DOB,
  and a DOB no form reads (two-digit years such as `2/3/61`, impossible dates). A banner whose name
  and DOB are not separated by whitespace (`…MarrowbyDOB`) gives no DOB, so nothing is approvable.
- The banner MRN is not in the subject; only the PID is (`readPatientBanner` returns one id). A short
  unlabelled MRN in a cell would not be caught by the known-value check.
- `fold` drops every combining or spacing mark, while Python drops only marks with a combining class.
  For Indic vowel signs, a known-name match can differ.
- The ported regexes keep Python's `\d` as ASCII after `fold`. `fold` maps any other script's decimal
  digit to ASCII.

## Mutations tried (59, each killed)

Each guard was inverted, deleted, or had its constant changed, one at a time, and the three chart test
files were run. Every mutation was killed by the tests named.

| Mutation | Killed by |
|---|---|
| P1 approve: unknown review accepted | a copied or hand-made review or approval is refused |
| P2 approve: shown bytes not compared | what the panel showed must be byte for byte what the review holds |
| P3 approve: shown not canonicalised | what the panel showed must be byte for byte what the review holds |
| P4 release: used approval not refused | the exact approved payload is released once, as the bytes that were shown |
| P5 release: approval not burnt | the exact approved payload is released once, as the bytes that were shown |
| P6 release: patient token not compared | an approval is bound to its patient and subject, and is used up by any attempt |
| P7 release: subject not compared | an approval is bound to its patient and subject, and is used up by any attempt |
| P8 release: stale not refused | an edit to the chart after approval is refused as stale |
| P9 release: re-prepare refusal ignored | an approval is bound to its patient and subject, and is used up by any attempt |
| P10 prepare: unread chart accepted | nothing is approvable without a chart read and a usable subject |
| P11 prepare: unusable subject accepted | nothing is approvable without a chart read and a usable subject |
| P12 prepare: hits not held | a held item points at its own row in the chart |
| P13 cell length off by one | null cells stay null, other non-text cells and over-long cells are held unreadable |
| P14 long cell checked | null cells stay null, other non-text cells and over-long cells are held unreadable |
| P15 null cell not skipped | the exact approved payload is released once, as the bytes that were shown |
| P16 sameKeys ignores count | what the panel showed must be byte for byte what the review holds |
| P17 sameKeys ignores prototype | canonical bytes and their validator refuse every other shape |
| P18 canonical value type unchecked | canonical bytes and their validator refuse every other shape |
| P19 held counts unchecked | canonical bytes and their validator refuse every other shape |
| P20 validator skips byte equality | canonical bytes and their validator refuse every other shape |
| P21 review not frozen | the review cannot be changed after it is made |
| P22 doseless meds kept | the review excludes meds with null, empty, or whitespace-only doses |
| P23 unquoted vitals kept | the exact approved payload is released once, as the bytes that were shown |
| P24 held counts not in bytes | the E0 probe in an allergy is held with a reason, not rewritten and not silently dropped |
| P25 subject fingerprint constant | an approval is bound to its patient and subject, and is used up by any attempt |
| P26 audit for forged review | a copied or hand-made review or approval is refused |
| P27 validator: non-text accepted as parse input | canonical bytes and their validator refuse every other shape |
| P28 prepare: subject not tied to chart patient | the subject must be the patient whose chart was read |
| P29 held index counts filtered rows | a held item points at its own row in the chart |
| P30 fingerprint drops recordIds | an approval is bound to its patient and subject, and is used up by any attempt |
| P31 fingerprint drops datesOfBirth | an approval is bound to its patient and subject, and is used up by any attempt |
| P32 fingerprint drops mrns | an approval is bound to its patient and subject, and is used up by any attempt |
| P33 subject token ignores pid | the exact approved payload is released once, as the bytes that were shown |
| G1 guard token ignores DOB | the subject must be the patient whose chart was read |
| I1 broken rules not refused | rules that cannot be compiled hold everything as an error |
| I2 no-name subject accepted | nothing is approvable without a chart read and a usable subject |
| I3 unreadable DOB accepted | nothing is approvable without a chart read and a usable subject |
| I4 known name not checked | banner values in a cell are held, and the subject is never kept on what is made |
| I5 known id not checked | banner values in a cell are held, and the subject is never kept on what is made |
| I6 counts not set aside | every row of the Python-graded table gets the same answer in JavaScript |
| I7 grouped record numbers not checked | every row of the Python-graded table gets the same answer in JavaScript |
| I8 URL-decoded form not checked | every row of the Python-graded table gets the same answer in JavaScript |
| I9 invisible chars kept | every row of the Python-graded table gets the same answer in JavaScript |
| I10 dashes not folded | every row of the Python-graded table gets the same answer in JavaScript |
| I11 non-ASCII digits not mapped | clean clinical text passes and each identifier kind is refused |
| I12 ASCII word boundary | letters outside ASCII are word letters, as in Python |
| I13 caseless groups not widened | every row of the Python-graded table gets the same answer in JavaScript |
| I14 caseless class ranges not widened | the translation uses no inline modifiers, compiles with the u flag, and widens caseless parts |
| I15 atomic group not atomic | every row of the Python-graded table gets the same answer in JavaScript |
| I16 unknown escape passed through | the translator refuses syntax it does not know, on both sides |
| I17 check error returns clean | anything but text, and a check that cannot run, is refused |
| I18 non-text accepted | null cells stay null, other non-text cells and over-long cells are held unreadable |
| I19 owns-next window wrong | every row of the Python-graded table gets the same answer in JavaScript |
| I20 amount not popped | every row of the Python-graded table gets the same answer in JavaScript |
| I21 round test wrong | every row of the Python-graded table gets the same answer in JavaScript |
| I22 impossible DOB accepted | every row of the Python-graded table gets the same answer in JavaScript |
| I23 suffixes kept as names | nothing is approvable without a chart read and a usable subject |
| I24 leading-years pop removed | every row of the Python-graded table gets the same answer in JavaScript |
| I25 labelled groups ignored | every row of the Python-graded table gets the same answer in JavaScript |
