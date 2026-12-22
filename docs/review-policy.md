# Review policy

Proposed 12 Nov 2026. Takes effect when John merges this PR. Changing this file needs John's yes.

Section 7 and the changes elsewhere in this file that go with it were added 21 Dec 2026 at John's direction. They take effect when John merges them.

## 1. Every PR, every pushed head
- No default model reviewer is live today. No default reviewer applies to PRs outside sections 2a and 2b.
- Required CI plus the Beta Tester's pass/fail apply to every PR.
- **Fable** (Fable 5.2 Oracle, read-only, medium effort) is the reviewer of record for everything in sections 2a and 2b. Fable stays the reviewer of record and the gate, except that another model listed in section 7a may give the merge PASS.
- **Opus 5.5** reads alongside Fable only on PRs that meet section 2a or 2b. It reviews code only, never PHI, and this alongside review is advisory. It counts as a merge PASS only when it is run to section 7a. A pre-send scan refuses diffs that match SSN, MRN or DOB patterns or touch patient-fixture paths. Every run is logged with repo, PR, head and tokens. The CTO runs it from the CTO box. It is paid from the Team monthly API credits. If those run out, it stops and asks John; it never uses paid credits.
- A future default reviewer can be added only by a later PR with John's yes.

## 2. When Fable is required
Fable reviews after required CI is green at the same head. The Beta Tester's pass/fail applies to every PR. That way Fable sees clean PRs.

### 2a. High-risk: sorted by the PR's file list. Any match makes it high-risk.
All 2a globs match case-insensitively against the full path, folders included. 2a only ADDS review and is never needed to trigger one. When in doubt, send it to Fable.

| Category | Matches (any changed path) |
|---|---|
| Patient data or deletes | `migrations/**`, `**/*patient*`, `**/*patient*/**`, `**/*retention*`, `docs/RETENTION.md`, `scripts/*patient*`, `**/*delete*` in `src/**` |
| Sign-in, accounts, Clerk | `**/*clerk*`, `**/*clerk*/**`, `docs/**/*clerk*`, `**/*auth*`, `**/*auth*/**`, `clients/apple/native-auth/**`, `**/*keychain*`, `**/*signin*`, `docs/NATIVE_SIGNIN*` |
| Logging and redaction (code) | `src/**/*log*`, `src/**/*redact*`, `src/**/*scrub*`, `**/*audit*`, `docs/**/*log-scrub*`, `docs/**/*logging*`, `**/*log-scrub*` |
| Secrets | `.env*`, `**/*secret*`, `**/*.op`, `**/*vault*`, `.envrc` |
| Infra, deploys, cost | `infra/**`, `**/*.tf`, `**/deploy*`, `**/*deployment*`, `docs/**/*deploy*`, `docs/**/*deployment*`, `.github/workflows/**` |
| App Store and release | `**/Info.plist`, `**/PrivacyInfo.xcprivacy`, `**/*.entitlements`, `**/fastlane/**`, `scripts/compose-portable-iphone.py`, `scripts/prepare-owned-*`, `**/Release*` |
| Database | `migrations/**`, `**/*.sql`, `**/models.py`, `**/schema*` |
| Live-user access | `**/*enrollment*`, `**/*practice*`, `**/*invitation*`, `**/*baa*`, `**/*agreement*`, `**/*onboarding*`, `**/*billing*`, feature-flag or settings defaults (`infra/standalone/**`, `**/config.py`) |
| Clinical / EHR | `**/*ehr*`, `**/*fhir*`, `**/*encounter*`, `**/*transcript*`, `src/cosmas_os/adapters/**` |
| Notes (src and clients only) | under `src/**` or `clients/**` only: `**/*note*` |

### 2b. Hard: any one of these
1. **2 or more red CI runs on the same failure:** the same check or test fails at two different heads.
2. **Very large:** more than **1,500 changed lines** (additions + deletions) or more than **25 files**. For reference, the 30-day p90 was 2,658 changed lines (PRs created 15 Oct–12 Nov 2026).
3. The author disputes a High or Blocking finding.

## 3. Skip Fable: allowlist only
A PR skips Fable ONLY if EVERY changed file matches an explicit skip allowlist, matched case-insensitively against the FULL path, folders included. John's four allowlist types are the only skip types: docs, copy, test-only and small UI. Any file outside the allowlist goes to Fable. Any 2a match anywhere in the PR goes to Fable. When in doubt, Fable. Any 2a match, or any 2b hard rule, beats every skip, and the PR goes to Fable.

| Type | Allowlist (full path, case-insensitive) |
|---|---|
| docs | `docs/**` and `*.md`, excluding sensitive docs. Sensitive means any 2a match, `docs/NATIVE_SIGNIN*`, `docs/operational-*`, `docs/RETENTION.md`, `docs/review-policy.md`, and the "Coding rules from review findings" section of `AGENTS.md`. |
| copy | No dedicated copy/strings/i18n folders or owned `.xcstrings`/`.strings` trees exist in this repo outside vendor. Product clipboard/answer-copy files under `web/src/` (for example `CopyAnswer.tsx`, `assistant-copy.ts`) are not this allowlist. |
| test-only | `tests/**` and `*.test.*`, plus synthetic fixtures (`**/fixtures/**`, `**/test-fixtures/**`, `**/__fixtures__/**`), and no 2a match on the full path. |
| small UI | Named UI-only folders with no data, sign-in or API code: `web/public/bots/**`. Other UI is mixed with API/data (for example under `web/src/**`) and is not on this allowlist. |

Those PRs need green checks. The Beta Tester's pass/fail applies to every PR. Every HOLES from Fable or a section 7a reviewer must be closed by a merge PASS (section 7a) at the final head; a delta-only re-check is fine. A PR that skips Fable must say "Fable not required (criteria)" in the PR body, naming the allowlist type, and the App Store Release Lead records that line in the ledger.

What we accept by allowlist skip: less depth on pure docs, named small-UI assets, and test-only changes that touch no 2a path. The hard rules (2b) are the backstop.

## 4. Rules that always hold
- No merge ask goes to John without a linked merge PASS (section 7a) at the exact head, or, for a section 3 PR, the "Fable not required (criteria)" line plus green CI and the Beta result.
- A PR that walls existing live users gets HOLES.
- After 3 HOLES rounds on the same PR, from Fable or any section 7a reviewer, the PR goes to the CTO before any further round.
- John can ask for a Fable review on any PR.
- Sorting uses the file list, never the title. A required-category file under a skip-category title is flagged to the CTO and John and goes to Fable.

## 5. Fable's upstream role
- **Plan review before coding.** On any ticket that will touch a 2a category, Fable reviews the ticket plan or design (read-only, medium effort) before the Build Lead, Plugin Specialist, Codex or Cursor agents start coding. Coding starts after Fable says PASS on the plan, or after the CTO accepts the named risks.
- **Coding rules.** Fable proposes refreshes to the "Coding rules from review findings" section in AGENTS.md, drawn from its findings. Changes go in by draft PR, with John's merge.
- **Weekly pattern review.** Every Thursday, Fable reads the past week's review ledgers, CI reds and HOLES from Fable and section 7a reviewers. It reports the top repeat failures, proposes rule updates, and flags any narrowing that let a real problem through.
- **Strategic direction.** Fable writes a periodic strategic review across the three repos, like the one on 12 Nov 2026, at John's request.

## 6. Who does what
- **App Store Release Lead:** sorts each PR by file list, sends required PRs to Fable or a section 7a reviewer, flags title and file mismatches, keeps the ledger (Fable and section 7a verdicts, skip lines and Opus runs, with model, effort, head, verdict and tokens), and owns release and CI files (signing, build numbers, release jobs, store metadata).
- **CTO:** owns routing. That means the CTO decides disputes about sorting and takes PRs after 3 HOLES rounds.
- **Build Lead, Plugin Specialist, Codex, Cursor agents:**
  - Read the AGENTS.md coding rules before coding.
  - Wait for Fable's plan PASS on high-risk tickets.
  - Run the relevant tests before pushing, and push once per round.
  - Fix every HOLES from Fable or a section 7a reviewer before asking for another review.
- **Nobody merges** without John's yes, except a bashboard lander PR that meets every condition in section 7b. An agent's say-so is never John's approval.

## 7. Merge PASS and hands-off merges

### 7a. Who may give a merge PASS
Where sections 1 to 4 send a PR to Fable or ask for a Fable PASS, a PASS from any reviewer in this table counts.

| Model | Lowest effort that counts |
|---|---|
| Fable | medium, as in section 1 |
| Claude Opus 5.5 | high |
| GPT-6.3 Astra | high |

- Smaller or faster models (for example Sonnet, Haiku and Sol) don't count, and neither does a listed model below its lowest effort.
- The reviewer starts with fresh context, is read-only, and did not write any of the change.
- The code-only, never-PHI, pre-send scan and run-logging rules in section 1 apply to every reviewer in the table except Fable.
- A merge PASS review may be run by the CTO or through bashboard, on any PR that needs one. The section 1 limits on where the Opus 5.5 alongside review runs and which PRs it reads don't apply to it.
- The PR body and the ledger record the model, effort, full head SHA and verdict. Name the model that really reviewed. Never record another model's review as a Fable PASS.
- HOLES from one reviewer can be closed by another, but the closing PASS must address each open finding.
- This covers merge reviews only. Plan review before coding (section 5) still needs Fable. When John asks for a Fable review on a PR, only Fable counts.

### 7b. Hands-off merge for bashboard lander PRs
A PR opened by the bashboard lander may auto-merge without John's yes for that PR only when ALL of these hold at the exact head that will merge:

1. Every required check is green.
2. The Beta Tester's result is a pass (section 1).
3. It has a merge PASS (section 7a), or, for a section 3 PR, the "Fable not required (criteria)" line.
4. No changed file matches section 2a, counting both the old and new paths of renames and the paths of deleted files. The lander sorts by the PR's file list. When in doubt, treat it as a match.
5. No HOLES are open from Fable, a section 7a reviewer or the Opus 5.5 alongside review, the PR is not waiting on the CTO (section 4), and John, Shawn or the CTO has no open objection or requested change on it.
6. It changes no file that sets rules or records owner decisions, including this file, `AGENTS.md`, `CANONICAL_PRODUCT_DECISIONS.md`, `CURSOR_MASTER_PROMPT.md`, `docs/DECISION_LOG.md`, `docs/CANONICAL_ARCHITECTURE_CONTRACT.md`, `docs/flight-plans/**`, `docs/validation/**` and `.cursor/**`.
7. No rule or recorded decision asks for John's yes to the change itself, for example a change of runtime or on-device model, weights or vendor. When in doubt, treat it as needing his yes.

The lander may turn on auto-merge, pinned to the approved head SHA, while the required checks are still running, because GitHub waits for them. Conditions 2 to 7 must already hold.

A new commit or a rebase resets this, whoever pushes it. The lander turns auto-merge off before it pushes one. It also watches the PR until it merges, and turns auto-merge off at once if the head changes or any of conditions 2 to 7 stops holding, for example a new HOLES, a Beta Tester fail or John asking for a Fable review. It turns auto-merge on again only when conditions 2 to 7 hold at the new head. If a head that was not approved merges anyway, the lander stops landing and tells John.

A PR that misses any of conditions 2 to 7 needs John's yes for that PR at its exact head, on top of whatever review it is missing. Once John has said yes, the lander may turn on auto-merge for that head. An agent's say-so never stands in for that yes. This section allows merging only. It does not allow a deploy, a store submission or a live identity change.
