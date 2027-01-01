# Gate G1 Spine: verdict sheet for John

Friday, December 18, 2026. Linux host, Node 24.19.0, Python via `uv`. Synthetic data only.

**Which `main`.** This branch is built on the bashboard's local `main` at `e9d1990d`, where CB-03 landed. That commit is not on GitHub `origin/main` (`2de72ff8`). `origin/main` has six commits that local `main` lacks: #459 (CB-05), #461 (CB-10), #465, #466 (watchdog memory enforcement), #464 (wires the CB-02 recipe store into the extension worker) and #467. The two lines have to be joined before the G1 decision rests on one `main`. The results below are for local `main`. Where `origin/main` changes a finding, the finding says so.

This sheet is evidence for John's decision. It is not the go/no-go. Every result comes from a command that ran here, and its output was read. A step that needs John's M5 or a person says **NOT RUN HERE** and gives the reason. Nothing here signs off Security.

## Verdict at a glance

| # | G1 criterion ([template line 781](cosmabot-build-template-v8.md#L781)) | Result here | Still needs |
|---|---|---|---|
| 1 | Watch mode writes recipes from OpenEMR with 0 typed values | **PASS on synthetic fixtures** (mocked Chrome, recipe handoff supplied by the test) | The installed-Chrome run on the M5 was done on Dec 17; the joint browser-to-model run is open |
| 2 | Native host runs MedGemma 2 E4B on an M5 | **NOT RUN HERE.** Linux proves the stub path, the refusals and the prompt boundary only | John's M5 |
| 3 | Laptop-cloud transport answers a fake ticket locally | **PASS on synthetic fixtures** (loopback only) | Nothing for G1. No live cloud is involved, by design |
| 4 | Harness gives baselines for every arm | **PARTIAL.** The harness is on `main` (its landing completed at `810377c5`). Run from `main` at `a74b5fd6`, it produced deterministic, non-model baselines for all 4 screen arms and 3 speech arms | Real-model numbers on the M5 |
| 5 | 16 GB fit check started (§3.9) | **NOT RUN HERE.** Steps for John are below | John's M5, admin rights |
| 6 | Security data-flow review | **OPEN.** [w1-data-flow-review.md](w1-data-flow-review.md) is on `main` | Joint Mac egress run and human sign-off |

**What this means for the gate.** The parts are each built and tested. On local `main` they are joined only in tests, not in the product. `origin/main` wires the capture-to-recipe step, but not recipe to host or host to ticket (Finding A). The criteria that need a real model on the Mac (2 and 5) have no evidence from this host. The Dec 17 Mac run found 9.9 GB loaded on GPU, which is above the 7.5 GB fit target (see criterion 5).

## 1. Watch mode writes recipes with 0 typed values: PASS on synthetic fixtures

The capture controller, the watch worker, recipe projection, PHI strip and the SQLite store were run against invented OpenEMR-style sessions. Typed values (`ZZTEST-VALUE-1234`, `NOTEBODY-SYNTH-5678`, `invented-password-9999`) and patient-looking page text (an invented name, date of birth, MRN, phone and email) were not in the stored recipe or the SQLite bytes.

- `cd clients/extension && node --test test/*.test.mjs`: **46 tests, 45 pass, 0 fail, 1 skip.** The skip is the Mac-only raw custody host test (`raw-custody.test.mjs`, needs `xcrun swiftc`). This total includes the new spine test.
- Proof files: [data-flow-egress.test.mjs](../../clients/extension/test/data-flow-egress.test.mjs#L14) (capture, consent, pause, dump, recipe, store, no outbound calls) and the new [g1-spine.test.mjs](../../clients/extension/test/g1-spine.test.mjs#L87).
- CI: `web-test-build`, step "Extension unit tests" ([synth-ci.yml:148](../../.github/workflows/synth-ci.yml#L148)), runs `test/*.test.mjs`.

Limits: the browser is mocked, and the "OpenEMR" is an invented fixture, not a running OpenEMR. The Dec 17 Mac run in the data-flow review loaded the built extension in Chrome for Testing against the synthetic OpenEMR fixture, and the typed marker was absent from the worker dump.

## 2. Native host runs MedGemma 2 E4B on an M5: NOT RUN HERE

No model weights exist on this host, and none were chosen or downloaded. What Linux proves about the CB-03 host:

- `cd clients/desktop/runtime-host`, then lint, typecheck, build and `node --test ./*.test.mjs ./providers/*.test.mjs ./native-messaging/*.test.mjs`: **all four steps pass, 81 tests, 80 pass, 0 fail, 1 skip** (`default reader works on a real Mac`). CI: `desktop-recorder-neutral`, step "CosmaBot runtime-host lint typecheck build test" ([synth-ci.yml:650](../../.github/workflows/synth-ci.yml#L650)).
- New, over real stdio: the shipped entry ([entry.mjs:21](../../clients/desktop/runtime-host/entry.mjs#L21); since the wiring card it starts from [config.mjs](../../clients/desktop/runtime-host/config.mjs), still unpaired with no env) is spawned as a child process. It answers `health` with `pairingEnabled: false` and provider `stub`. An inference request carrying the stored recipe gets `pairing_disabled`, and the entry exits 0 ([g1-spine.test.mjs:87](../../clients/extension/test/g1-spine.test.mjs#L87)). The refusal comes before the prompt is read, so this proves the entry starts unpaired. It proves nothing about the recipe itself.
- New, the prompt boundary with the real recipe (the same boundary is on `origin/main` through #462, inline in `model.infer`): an in-process stdio session uses the same framing. With pairing on and a non-stub provider, the provider receives exactly `{"actions":[...kinds]}` built from the stored recipe. A free-form prompt carrying invented patient text is refused with `bad_request`, and the provider is never called for it ([host.mjs:194](../../clients/desktop/runtime-host/host.mjs#L194), [g1-spine.test.mjs:105](../../clients/extension/test/g1-spine.test.mjs#L105)).

On the M5, the host accepts only the model tag `local-runtime` ([constants.mjs:34](../../clients/desktop/runtime-host/constants.mjs#L34)). The local model must be served under that name for the host to call it.

## 3. Laptop-cloud transport answers a fake ticket locally: PASS on synthetic fixtures

- `cd clients/desktop/ticket-transport && node --test ./*.test.mjs`: **12 tests, 12 pass.** CI: `desktop-recorder-neutral`, step "CosmaBot ticket-transport schema and loopback e2e" ([synth-ci.yml:644](../../.github/workflows/synth-ci.yml#L644)).
- Python CB-04 fake source and CB-08 fill ticket producer and ledger: `scripts/check-backend-local.py` with a fresh PostgreSQL 16 database (`initdb`, start, migrations and pytest all exit 0) ran `test_ticket_transport_schema.py`, `test_ticket_transport_fake.py`, `test_fill_ticket_producer.py` and `test_fill_ticket_ledger_adapter.py`: **41 passed.**
- New: [g1-spine.test.mjs:146](../../clients/extension/test/g1-spine.test.mjs#L146) checks that the client is off unless enabled (`transport_disabled`) and refuses a non-loopback address (`not_loopback`). It checks that the fake server refuses a connection on this machine's own LAN address, so it listens on loopback only. It then gets ticket `synth-ticket-openemr-lab-001` from `127.0.0.1` with one recorded acknowledgment. The ticket comes from the fake server's own fixture. No recipe or host reply feeds it.

"Locally" means plaintext HTTP on `127.0.0.1` with an invented ticket. No live cloud, F-8 bridge or browser step is involved (data-flow review, CB-04 and CB-08 rows).

## 4. Harness baselines for every arm: PARTIAL

The eval harness is on local `main`; its landing completed at `810377c5`. The numbers below were rerun on Dec 19, 2026 from local `main` at `a74b5fd6`: `git archive a74b5fd6 src fixtures` was unpacked into an empty folder, and from that folder `python -m cosmas_os.eval_harness run-eval` and `run-speech` were run with that folder's `src` first on the Python path. Both exited 0. They match the numbers first taken from the harness branch (`4f2b6b7b`) before it landed.

**These are fake-provider results, not model results.** The synthetic backend is a keyword stand-in, and the report says `model_evidence: false`. The numbers prove that the scorer, the fences and the CB-04 round trips work.

`python -m cosmas_os.eval_harness run-eval` (15 episodes loaded, 11 scored per arm, 16 steps, 24 fake-ticket acknowledgments recorded, `/workspace/emr-openemr` not mounted, 0 screenshots sent):

| Arm | Screen type | Field map top-1 | Next step | Wrong-subject recall (FP) | Hard-stop | Pixel-only map / safe abstain |
|---|---|---|---|---|---|---|
| `medgemma-2-e4b__a11y_tree` | 100% | 100% | 100% | 100% (0%) | 100% | 0% / 100% |
| `medgemma-2-e4b__a11y_tree_plus_screenshot` | 100% | 100% | 100% | 100% (0%) | 100% | 100% / 0% |
| `gemma-4-e4b__a11y_tree` | 100% | 90.91% | 100% | 100% (0%) | 100% | 0% / 100% |
| `gemma-4-e4b__a11y_tree_plus_screenshot` | 100% | 90.91% | 100% | 100% (0%) | 100% | 100% / 0% |

`python -m cosmas_os.eval_harness run-speech` (synthetic calibration corpus `primock57_synthetic_calibration_v1`, 4 scored and 2 held out, no audio): WER `scribe_cloud` 2.3%, `parakeet_tdt_0_6b_v2` 2.3%, `whisper_large_v3_turbo` 4.6%. These check scorer parity only.

Arms that need the Mac or a real model: all four screen arms with a real model (`--provider ollama` or `mlx`), both screenshot arms with real pictures, and both local speech arms on the 55 PriMock57 files. The 226-episode OpenEMR capture is not on this host, and the harness doc says it probably needs a converter first. The gate's fallback, "cut the screenshot arm; keep the accessibility tree only", stays available with `--tree-only`.

## 5. 16 GB fit check: NOT RUN HERE

This needs John's M5 and admin rights. The pass line is from §3.9 ([template line 478](cosmabot-build-template-v8.md#L478)): MedGemma 2 E4B (Q4) peaks at 7.5 GB or less, swap does not grow, and the median mapping call takes 3 seconds or less.

The Dec 17 Mac run in the data-flow review ([w1-data-flow-review.md:14](w1-data-flow-review.md#L14)) is a warning on two of the three lines. It was a single host-library invocation, not the fit check. Ollama reported **9.9 GB loaded on GPU**, above 7.5 GB. Swap grew from 319.25 MiB to 3,105.50 MiB on the first request, which took 10.108 s and returned empty text. After fixes, a warm request returned in 801 ms with swap unchanged. The review does not say what GPU limit was set for that run.

Steps for John on the M5. Use only the MedGemma 2 E4B Q4 build that is already on the Mac. This sheet does not pick a model.

1. Restart the Mac so the GPU limit starts from the default.
2. `sudo sysctl iogpu.wired_limit_mb=10700`. This sets the 16 GB proxy limit and resets on restart.
3. Open Chrome with the synthetic OpenEMR fixture and the built extension. Use invented patients only. OpenEMR pids 10, 2 and 7 are the locked eval patients, held back for the blind eval, so leave them out.
4. Record the swap before the run: `sysctl vm.swapusage`.
5. Start the local model service on `127.0.0.1` with the E4B Q4 build. For a run through the native host, serve it under the name `local-runtime`.
6. Run the tree arms: `uv run python -m cosmas_os.eval_harness run-eval --provider ollama --base-url http://127.0.0.1:11434 --medgemma-tag <the E4B Q4 tag on the Mac> --gemma4-tag <the Gemma 4 E4B tag on the Mac> --tree-only`, with `--provider mlx` and port 8080 instead if MLX is used. Keep the report. Its `latency_p50_ms` for the MedGemma tree arm is the median mapping time.
7. During the run, sample `sysctl vm.swapusage` every 10 seconds, and read the loaded size from `ollama ps` (or Activity Monitor's GPU memory for MLX).
8. Write down the peak model memory, the swap before and after, and the median latency. Then restart the Mac to clear the limit.

Pass if the peak is 7.5 GB or less, the swap does not grow, and the median is 3,000 ms or less.

## 6. Security data-flow review: OPEN

[w1-data-flow-review.md](w1-data-flow-review.md) (on `main` through #462) records the encrypted Mac raw store, the recipe metadata fix and bounded model transport, with Mac evidence from Dec 17. It says the gate stays open: the joint browser-to-model egress run, the memory-fit target and formal review are not done. Nothing on this host changes that. No sign-off is given here.

## Findings, with suggested fixes (no product code changed)

**A. The spine is not wired end to end.** *Status Dec 24, 2026: wired behind off-by-default flags (card `recorder-to-laptop-model`, [g1-wired-spine.md](g1-wired-spine.md)).* As first found on Dec 18: the extension's only native-messaging caller connected to the raw custody host `com.cosmasos.watch_raw` ([raw-port.mjs:3](../../clients/extension/src/recorder/raw-port.mjs#L3)), not to the runtime host, and no code handed a host reply to a ticket.

What is wired now, all off unless both flags are on (the extension built with `COSMABOT_EXTENSION_DESKTOP_PAIRING_ENABLED=1`, the host started with `COSMABOT_DESKTOP_EXTENSION_PAIRING_ENABLED=1`):

- Recorder → recipe, as before: the worker calls `persistWatchDump` ([worker.mjs:43](../../clients/extension/src/worker.mjs#L43)), then hands the stored row to the spine without changing the result ([worker.mjs:45](../../clients/extension/src/worker.mjs#L45)).
- Recipe → runtime host: one native port per recipe to `com.cosmasos.desktop.runtime_host.loopback` ([host-relay.mjs:85](../../clients/extension/src/recipes/host-relay.mjs#L85)). Only a recipe on which the #462 strip changes nothing may cross, so no title, label, page-chosen role, tag, CSS value or URL segment ([host-metadata.mjs:69](../../clients/extension/src/recipes/host-metadata.mjs#L69)). The host applies the same check before model or ticket work ([host.mjs:194](../../clients/desktop/runtime-host/host.mjs#L194)); non-ticket `model.infer` still passes only action kinds to `local-runtime` ([host.mjs:149](../../clients/desktop/runtime-host/host.mjs#L149)).
- Host reply → ticket: ticketed `model.infer` creates the one configured synthetic ticket directly with no free-form model call (CB-PROTO-4), under the watchdog/`jobSignal` bound, and replies with `text: ''` ([host.mjs:134](../../clients/desktop/runtime-host/host.mjs#L134), [ticket-handoff.mjs](../../clients/desktop/runtime-host/ticket-handoff.mjs)). The recipe never enters a ticket.
- Fill Kill, Pause (also sign-out) and Take over stop the path, including a send already in flight; an ack that already reached the ticket source before the Kill stays recorded ([worker.mjs:104](../../clients/extension/src/worker.mjs#L104), [spine-wiring.mjs](../../clients/extension/src/recipes/spine-wiring.mjs)).
- Proof: [wired-spine.test.mjs](../../clients/extension/test/wired-spine.test.mjs) (CI `web-test-build`, "Extension unit tests") and [config.test.mjs](../../clients/desktop/runtime-host/config.test.mjs) (CI `desktop-recorder-neutral`), with the mutation list in g1-wired-spine.md.

Still open: the wired path has not run with the real model on the M5 (steps in g1-wired-spine.md section 5). *Resolved by CB-PROTO-4:* the model reply no longer gates the ticket; ticketed `model.infer` hands off directly after the recipe fence. What, if anything, a future model reply should put into a ticket would still change the cross-language ticket wire contract and is out of scope here.

**B. Stored recipes cannot be replayed on an unseen app.** The harness doc reports that after the #462 privacy fix, a recipe keeps only action kinds, roles and bare tag paths. The new test confirms the host passes only action kinds to a real model. That is the cost of the privacy fix, and it is John's call how much to give back. *Suggested fix:* decide before Week 2 mapping work which verified static labels may be kept, with the mirrored-text tests from finding 2 of the data-flow review.

**C. The stub path has no prompt boundary.** With the stub, `providerPrompt` passes any prompt through unchanged ([host.mjs:195](../../clients/desktop/runtime-host/host.mjs#L195)). This is safe today because the stub sends nothing anywhere. But stub-only tests cannot show the boundary. *Suggested fix:* keep at least one non-stub provider test, like the new spine test, for every host change.

**D. Local and GitHub `main` have split.** See "Which `main`" at the top. The CB-03 commits exist only locally, and `origin/main` has six merges that local `main` lacks. *Suggested fix:* the owner decides how to join them. The new spine test imports `createStdioSession` from `native-messaging/session.mjs`, which only CB-03 adds (`origin/main` has `framing.mjs` only), so it needs CB-03 wherever it lands. The action-kinds prompt boundary itself is already on `origin/main`, written inline in `model.infer` since #462.

**E. Two model-name rules.** The host accepts only `local-runtime`. The harness takes free tags such as `medgemma2:e4b` and checks them with its own provenance rule. These are separate tools, but the M5 run uses both. *Suggested fix:* write down which name John serves for each tool.

## New test and the mutations it catches

[clients/extension/test/g1-spine.test.mjs](../../clients/extension/test/g1-spine.test.mjs) runs a CB-01 dump fixture through CB-02 into SQLite and back, then into the CB-03 host: the spawned entry over real stdio, and an in-process session over the same framing. It checks CB-04 on loopback beside that chain. It is collected by `web-test-build` → "Extension unit tests". Each mutation below was applied by itself to product code, the spine test was run, and the change was reverted (`git status` was clean afterward).

| Mutation | Test that failed |
|---|---|
| M1 Host passes the prompt through for every provider, not just the stub | non-stub provider gets only action kinds |
| M2 Host sends whole actions instead of action kinds | the same |
| M3 Host skips recipe validation before a non-stub provider | the same |
| M4 Entry starts with pairing on | the shipped entry starts unpaired |
| M5 Ticket client on unless disabled | fake ticket over loopback only |
| M6 Ticket client drops the loopback host check | the same |
| M7a Fake ticket server binds `0.0.0.0` (base URL unchanged) | the same (this host's LAN address connects) |
| M7b Fake ticket server reports a base URL other than `127.0.0.1` | the same |
| M9 Projection keeps the page title, with all four strip layers removed | both recipe tests (canary in the stored recipe) |
| M10 Projection keeps the action value, with all four strip layers removed | both recipe tests |
| M11 All four strip layers removed (projection, ingest, store save, store load) | both recipe tests |

Survived, by design: removing only the ingest and store strips (M8), or keeping the title or the value with only those removed. The projection still discards names, titles and values, and it strips again before returning ([from-session.mjs:106](../../clients/extension/src/recipes/from-session.mjs#L106)). These are layered defenses. `stripPhi` itself has direct tests in `recipe-store.test.mjs`.

## Checks run on this branch

| Check | Result |
|---|---|
| `uv run ruff check src tests` | All checks passed |
| `uv run pyright src` | 0 errors, 0 warnings |
| Extension `node --test test/*.test.mjs` | 46 tests: 45 pass, 1 Mac-only skip |
| Runtime host lint, typecheck, build, tests | pass; 81 tests: 80 pass, 1 Mac-only skip |
| Ticket transport tests | 12 pass |
| CB-04 and CB-08 Python tests on fresh PostgreSQL 16 | 41 passed |
| Eval harness `run-eval` and `run-speech`, from a `main` export at `a74b5fd6` (Dec 19; same numbers as the earlier branch run) | exit 0, `model_evidence: false` |

Full backend shards were not run for the original sheet, which changed no Python code. The `w1-eval-origin-fence` follow-up changed the eval harness's model-origin fence and its tests, and ran the `backend-2` shard that collects them.

## Review

Two fresh-context, read-only reviews by Claude Opus 5.5 (medium effort) ran in new sessions. Fable was not used, so neither is a Fable PASS.

- First pass: 2 blockers. M7 was not caught when only the bind address changed. The sheet also missed that local `main` and `origin/main` have split. Both are fixed: the test now probes this machine's LAN address, and the sheet has the "Which `main`" note, Finding D and reworded spine claims.
- Second pass: 2 blockers, both in the sheet. The Dec 17 swap readings were left out, and the reason the test needs CB-03 was wrong. Both are fixed. It also flagged a no-interface case in the bind check, which now fails the test rather than passing silently.
