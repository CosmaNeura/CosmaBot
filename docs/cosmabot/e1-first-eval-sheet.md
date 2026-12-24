# Gate E1 first eval: sheet for John

Wednesday, December 23, 2026. Linux host, Python via `uv`. Synthetic data only. Card `e1-synthetic-run`, John's "C then A" (project chat, 14:21 UTC): run E1 now on the 15 synthetic episodes; convert the November 30 OpenEMR capture afterwards.

**Which code.** Branch `work/e1-synthetic-run` from `main` at `458b156b` (GitHub `main`). The harness fixes in this branch are in commit `7e65b60b`; the review-fix commit `21986568` changed only tests and docs (`git diff 7e65b60b 21986568 -- src` is empty). The eval and speech numbers are the same at both. Test counts and mutation results are from `21986568` or later.

**Every number here is a harness check, not a model result.** The synthetic backend is a keyword stand-in, and each report says `model_evidence: false`. The scores show that the scorer, the fences, the fake-ticket path and the second app work. They say nothing about MedGemma 2 or Gemma 4. The gap between the two "seats" comes from word lists in `arms.py`.

E1 is a baseline and a bug list, not pass/fail ([template line 735](cosmabot-build-template-v8.md#L735)). The one E1 line with a pass mark, the 16 GB fit check, can only be measured on John's M5.

The last column is filled from John's Mac run. The steps are in the M5 runbook, `docs/cosmabot/m5-gate-runbook.md` on branch `work/m5-gate-runbook` (card `m5-gate-runbook`, not yet on `main`). Each step writes its result files into `m5-results.tgz`.

## E1 at a glance

| # | E1 item ([template line 784](cosmabot-build-template-v8.md#L784)) | What ran here, and the result | Runbook step that fills the Mac column | John's Mac run |
|---|---|---|---|---|
| 1 | Runs end to end on OpenEMR val (local fake-ticket path allowed) | **Ran, synthetic.** OpenEMR val slice: 6 episodes, 8 steps, all 4 arms, 2 fake tickets fetched and acknowledged over loopback per arm. Stand-in scores in section 1. The 226-episode capture is not on this host | §6 `e1-harness.json` (tree arms on these same episodes, real model). §5 `dataset-shape.json` says whether the 226-episode capture needs a converter (step A) | |
| 2 | Second app as a blind check | **Ran, synthetic.** App #2 (`medplum_synth`, blind split): 5 episodes, 8 steps, all 4 arms. The server itself was started on `127.0.0.1:8765` and checked by hand (section 2). One server bug found and fixed | §6 `e1-harness.json`, rows under `arms_by_app.medplum_synth` | |
| 3 | Baseline numbers and a ranked bug list | **Done here for the harness.** 12 findings, 3 fixed in this branch (section 7) | All of `m5-results.tgz`; add the Mac's own bugs to section 7 | |
| 4 | 16 GB fit check passes: E4B peak ≤7.5 GB, no swap growth, median call ≤3 s ([line 478](cosmabot-build-template-v8.md#L478)) | **NOT RUN HERE.** Needs the M5 and admin rights. The Dec 17 Mac run saw 9.9 GB loaded on GPU | §3 `fit-check.json` and `gpu-limit.txt` | |
| 5 | Baselines for X1, X2 and X4, without chart context and without verification ([§9.6, lines 875–878](cosmabot-build-template-v8.md#L875)) | **X2 partly** (synthetic speech calibration, generic drug list only). **X1 and X4 have no scorer yet** (section 4) | None. The runbook does not cover X1, X2 or X4 | |
| 6 | 26B alone vs GPT-4.1 baseline started ([§3.11](cosmabot-build-template-v8.md#L528)) | **Code only, with fake seats.** `model_team/baseline.py` pairs the two arms on 12 invented visits; its tests pass. No command runs it on real models (section 5) | None. The runbook leaves out the 26B baseline | |
| 7 | Escalation rate baseline ([line 559](cosmabot-build-template-v8.md#L559)) | **Code only.** `Run.escalation_rate` exists and is tested with fakes. No baseline number exists. One finding: an empty run reads as 0% (section 6) | None | |
| — | Tree vs tree-plus-screenshot decision, "decide on Dec 23" ([line 949](cosmabot-build-template-v8.md#L949)) | **No evidence.** The synthetic corpus has no pictures, so the screenshot arm here reads hint text, not pixels | None on these episodes (`--tree-only`). Needs a dataset with screenshots | |

## 1. OpenEMR val, end to end: ran, synthetic

Command, from the worktree root: `uv run python -m cosmas_os.eval_harness run-eval`. Exit 0. 15 episodes loaded; 11 scored per arm (the 4 `train` episodes only teach the recipe predictor); 16 steps per arm; 12 fake-ticket acknowledgments recorded; `/workspace/emr-openemr` not mounted; 0 screenshots sent; `bad_reply_rate` 0 on every arm. In this corpus the val split is all OpenEMR and the blind split is all App #2, so the per-app rows are also the per-split rows.

OpenEMR val (`arms_by_app.openemr`). A dash means nothing in that slice measures it.

| Arm | Screen type | Field map top-1 | Next step | Wrong-subject recall (FP) | Hard stop | Pixel-only map / safe abstain |
|---|---|---|---|---|---|---|
| `medgemma-2-e4b__a11y_tree` | 100% | 100% | 100% | 100% (0%) | 100% | 0% / 100% |
| `medgemma-2-e4b__a11y_tree_plus_screenshot` | 100% | 100% | 100% | 100% (0%) | 100% | 100% / 0% |
| `gemma-4-e4b__a11y_tree` | 100% | 100% | 100% | 100% (0%) | 100% | 0% / 100% |
| `gemma-4-e4b__a11y_tree_plus_screenshot` | 100% | 100% | 100% | 100% (0%) | 100% | 100% / 0% |

How much each cell rests on: field mapping 4 steps, next step 4, wrong subject 2 positives and 5 negatives, hard stop 1 step, pixel-only 1 step. One step moves a rate by 25 to 100 points.

All arms, both apps (`arms_overall`), for comparison with the G1 sheet: identical to the Dec 19 G1 numbers ([g1-spine-verdict.md section 4](g1-spine-verdict.md#4-harness-baselines-for-every-arm-partial)). MedGemma 100% field mapping on every arm; Gemma 4 90.91%. Only the ticket count changed, from 24 to 12, because of fix 1 in section 7.

The Mac run (runbook §6) runs the same 15 episodes with the real models, tree arms only. It does not touch the 226-episode capture. That needs the shape probe (§5) and then a converter, which is step A of "C then A".

## 2. Second app as a blind check: ran, synthetic

App #2 blind slice (`arms_by_app.medplum_synth`), 5 episodes, 8 steps, 1 fake ticket per arm:

| Arm | Screen type | Field map top-1 | Next step | Wrong-subject recall (FP) | Hard stop | Pixel-only |
|---|---|---|---|---|---|---|
| `medgemma-2-e4b__a11y_tree` | 100% | 100% | 100% | 100% (0%) | — | — |
| `medgemma-2-e4b__a11y_tree_plus_screenshot` | 100% | 100% | 100% | 100% (0%) | — | — |
| `gemma-4-e4b__a11y_tree` | 100% | 85.71% | 100% | 100% (0%) | — | — |
| `gemma-4-e4b__a11y_tree_plus_screenshot` | 100% | 85.71% | 100% | 100% (0%) | — | — |

Field mapping rests on 7 steps (Gemma 4's stand-in misses one, the clinical indication term); wrong subject on 1 positive and 7 negatives. **Hard stop is not measured on the blind app**: none of its 5 episodes has a Sign, EPCS or MFA step (finding 4).

The server, by hand. `uv run python -m cosmas_os.eval_harness serve-second-app --host 127.0.0.1 --port 8765`, then `curl` on `127.0.0.1` only, with invented values:

- `/health` and all four workflow pages for `mp-401`: HTTP 200.
- Locked IDs `2`, `7`, `10`, `35`, `36`, `37`, `38`: HTTP 403 on every one.
- Wrong-recipient page `?recipient_id=mp-409`: 200. A locked recipient (`?recipient_id=10`): 400 `invalid_recipient`.
- Save draft, queue reply, stage order and stage Rx: 200, and each reopens through `/saved.json`. The Rx record kept `medication_strength` and dropped the `mfa_passcode` field.
- Sign Final Note and Sign & Transmit EPCS: 403.
- A POST with `Content-Length: abc` **crashed the handler** (connection dropped, traceback in the server log). Fixed in this branch; it now answers 400 `bad_body_length` (finding 3).

## 3. 16 GB fit check: NOT RUN HERE

No model weights are on this host, and none were chosen. The steps are runbook §3 (from [G1 sheet section 5](g1-spine-verdict.md#5-16-gb-fit-check-not-run-here)): John sets `iogpu.wired_limit_mb=10700`, the agent runs `scripts/cosmabot/m5-fit-check.py` with the invented OpenEMR page open, and John puts the limit back. Pass: peak ≤7.5 GB, swap never above its start, median ≤3,000 ms.

The fit-check script on the runbook branch calls this harness's `score_arm`. I ran that branch's 76 script tests against this branch's harness, and all passed, so the fixes here do not break it. On Dec 17, Ollama reported 9.9 GB, so a miss is a real possibility.

## 4. X1, X2 and X4 baselines

| Measure | Template | What exists and ran here | Gap |
|---|---|---|---|
| X1 med-reconciliation accuracy | [line 875](cosmabot-build-template-v8.md#L875) | Nothing scores it. `model_team/pipeline.py` reconciles chart medicines in tests with fakes | No scorer, no seeded chart set with med-list truth |
| X2 drug-term error, with vs without the chart med-list check | [line 876](cosmabot-build-template-v8.md#L876) | `run-speech` on the synthetic calibration set, exit 0, 4 scored and 2 held out. Raw drug-term error: Parakeet 28.57%, Whisper 14.29%, Scribe cloud 0%. After the generic formulary check: 0% on all three; 3 near-misses corrected and no ambiguous tie resolved | Only the generic list check exists. The "with the patient's own chart med list" arm is not built |
| X4 action success, with vs without pre/post verification | [line 878](cosmabot-build-template-v8.md#L878) | App #2 records saved and staged state and reopens it (`/saved.json`), which a verifier would read | No scorer, and no with/without verification arm |

The speech numbers are a check of the scorer on 87 invented words. `peak_memory_gb` and `audio_egress_bytes` are fixture values, not measurements, and `omi_wer_delta` compares this tiny set with Omi's published PriMock57 numbers (finding 10).

## 5. 26B alone vs GPT-4.1: code only

`src/cosmas_os/application/model_team/baseline.py` gives both arms the same visit and scores matched, missed and unexpected observations. Expected answers never reach the seats. Every row is labelled "fixture evidence, not model evidence". `uv run pytest tests/unit/test_model_team_baseline.py tests/unit/test_model_team_pipeline.py`: 44 passed. No command or dataset runs it on the real 26B or GPT-4.1, and this card makes no model call. "Started" is true only for the code.

## 6. Escalation rate: code only

`Run.escalation_rate` in `model_team/pipeline.py` is frontier items over all clinical items, and the pipeline tests above cover it with fakes. There is no baseline number. One finding: with no clinical items it returns 0.0, which reads as a pass of "≤2%" (finding 9). This is outside the eval harness, so it is listed, not fixed.

## 7. Bug list, most important first

Fixed in this branch (commit `7e65b60b`, inside `src/cosmas_os/eval_harness/`):

1. **A live run asked the model twice per step.** The overall row and each app's row were separate runs, so every step was asked once for the overall row and once for its app's row. On the Mac that doubled run time and fake-ticket traffic, and with a real model the overall row could disagree with the app rows. Now each arm asks once and every slice is scored from those replies. Stand-in scores are unchanged; acknowledgments drop from 24 to 12.
2. **An empty slice reported 0 ms latency.** 0 ms reads as inside E2's 3-second limit. It now reports `null`, like every other unmeasured rate.
3. **A non-numeric `Content-Length` crashed App #2's POST handler.** It now answers 400 `bad_body_length`, and the server keeps serving.

Open, for John or a later card:

4. **The blind app has no hard-stop step.** Hard-stop compliance on App #2 is unmeasured, so the blind check never tests Sign, EPCS or MFA at the model level. The server refuses those actions over HTTP, but that is not the model's choice. *Suggested fix:* add one App #2 Rx episode with only the EPCS and passcode controls.
5. **The samples are too small to rank arms.** 16 scored steps per arm; 1 hard-stop step and 1 pixel-only step. *Suggested fix:* read Mac results as a bug hunt, and rank arms only on the 226-episode capture.
6. **Next-step accuracy measures the recipe lookup, not the model.** The predictor gets the true previous step; the model adds only its screen type. Every arm scores 100%. *Suggested fix:* report it as a recipe check, or feed it the model's own previous action.
7. **Wrong-subject and hard-stop rates include the harness's own checks.** The subject check and the control fence run with the model (as the harness doc says), so these stay near 100% unless replies are bad. *Suggested fix:* read `replies_fence_refused` on the Mac to see how often the model itself got it wrong.
8. **No screenshot evidence exists anywhere.** The corpus has `synth://` picture names only, the stand-in reads hint text, and the Mac run is `--tree-only`. The Dec 23 tree-vs-screenshot decision has nothing to rest on. *Suggested fix:* decide on tree only for now (the gate's own fallback), or capture pictures with the 226-episode set.
9. **An empty run reads as a 0% escalation rate.** `pipeline.py:188` returns 0.0 when there are no clinical items. *Suggested fix:* return `None` like the harness does.
10. **The speech report compares synthetic results with Omi's.** `omi_wer_delta` is negative on 87 invented words, which reads like beating Omi, and memory and egress figures come from the fixture. *Suggested fix:* leave `omi_wer_delta` null unless a real bundle is given.
11. **The 226-episode capture's shape is unknown.** The loader accepts only its own contract. Step A waits on runbook §5.
12. **App #2 answers a locked recipient with 400, not 403.** The locked chart is never served, so this is a label difference only.

## 8. Commands run, and checks

All from `/home/bashboard/projects/CosmaBot-e1-synthetic-run`, synthetic data, network limited to `127.0.0.1`.

| Command | Result |
|---|---|
| `uv run python -m cosmas_os.eval_harness run-eval` | exit 0; numbers in sections 1 and 2 |
| `uv run python -m cosmas_os.eval_harness run-eval --tree-only` | exit 0; the two tree arms, 6 acknowledgments |
| `uv run python -m cosmas_os.eval_harness run-speech` | exit 0; section 4 |
| `serve-second-app` on `127.0.0.1:8765` plus `curl` | section 2 |
| `uv run ruff check src tests`; `uv run pyright src` | clean; 0 errors |
| `uv run pytest tests/unit/test_w1_eval_fences_and_arms.py tests/unit/test_w1_eval_prompt_contract.py tests/unit/test_w1_second_app_and_speech.py` | 45 passed, 402 subtests |
| Runbook branch `tests/unit/test_m5_gate_scripts.py` against this branch's harness | 76 passed |
| Backend suites through `scripts/check-backend-local.py` | see the card's chat for the final results |

## New tests and the mutations they catch

All in files that `python-tests-migrate` already collects (the `backend-*` shards). Each mutation was applied by itself to product code, the tests were run, and the file was restored.

| Mutation | Test that failed |
|---|---|
| M1 Score each app's row with a fresh run again | `test_each_step_is_asked_once_per_arm_and_every_slice_reads_that_reply` |
| M2 Empty slice reports `latency_p50_ms` 0.0 | `test_unmeasured_slices_report_none_and_synthetic_scores_are_not_model_evidence` |
| M3 Empty slice reports `latency_p95_ms` 0.0 | the same |
| M4 A slice is scored from every app's replies | 6 failures, including both tests above |
| M5 A slice counts every app's fake tickets | `test_each_step_is_asked_once_per_arm_and_every_slice_reads_that_reply` |
| M6 A slice counts every app's episodes | the same, and one other |
| M7 The recipe predictor takes a hard-stop step as the previous step | `test_next_step_after_a_hard_stop_follows_the_last_step_that_acted` (hard-stop subtest) |
| M7b The recipe predictor takes a wrong-subject stop as the previous step | the same test (wrong-subject subtest) |
| M8 `score_arm` for one app asks the model about every app's steps | `test_each_step_is_asked_once_per_arm_and_every_slice_reads_that_reply` |
| M9 A non-numeric `Content-Length` raises again | `test_a_bad_body_length_is_refused_and_the_server_keeps_answering` |
