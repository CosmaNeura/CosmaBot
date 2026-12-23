# Week 1 Eval Harness, Unseen Second Test App & PriMock57 Speech Baseline

Covers Week 1 (`D2–D6`, Mon Dec 14 – Fri Dec 18, 2026) deliverables in
`docs/cosmabot/cosmabot-build-template-v8.md` (`§3.4`, `§3.7`, `§4`, `§5`, `§6`, `§7 G1`, `§9.6`)
for card `w1-eval-harness-app2`. Synthetic data only; zero per-EHR agent code.

---

## 1. Host Dataset Probe & Dual-Source Dataset Loader

- **`/workspace/emr-openemr/` probe on Linux worker (`vm-bashboard-eus2-01`):**
  `probe_openemr_dataset_host()` reports `mounted: false` (the 226-episode Nov 30 OpenEMR 8.5.0
  capture lives on the eval box / John's Mac, per `.bashboard/private/PROJECT.md`).
- **In-repo synthetic multi-app corpus (`fixtures/synthetic/w1_eval/episodes.json`):**
  15 validated episodes across `openemr` and `medplum_synth` covering all four alpha workflows
  (`wf1_visit_note`, `wf2_patient_message`, `wf3_lab_order`, `wf4_rx_order`), `train` / `val` /
  `blind` splits, CB-04 fake-ticket hydration (`synth-ticket-openemr-lab-001`,
  `synth-ticket-openemr-lab-002`), `chart_switch`, `wrong_recipient`, `eprescribe_off`
  (Sign/EPCS/MFA/unlabelled hard-stop stress), and `pixel_only` remote-desktop stress steps.
- **Locked eval subject fence (`src/cosmas_os/eval_harness/subject_fences.py`):**
  Refuses OpenEMR pids `10, 2, 7` and GNU Health IDs `35, 36, 37, 38` (across raw integers,
  zero-padded strings, and prefixed tokens such as `pid-10` or `gnuhealth-036`), and fails closed
  on unknown or omitted `app_id`.

---

## 2. Unseen Second Open-Source Test App Selection & Licence Audit

Selected upstream architecture: **Medplum Provider App (`medplum/medplum`)**.

| Candidate | SPDX Licence | Commercial Use | Copyleft / Network Offer | Verdict |
|---|---|---|---|---|
| **Medplum Provider App (`medplum/medplum`)** | **Apache-2.0** | Yes (with patent grant) | **None** | **Selected (`medplum_synth`)** — modern React/Mantine SPA landmarks and clinical labels distinct from OpenEMR's PHP/Bootstrap frames |
| OpenMRS 3 Frontend (`openmrs/openmrs-esm-core`) | MPL-2.0 + Healthcare Disclaimer | Yes | File-level copyleft | Viable external target; heavier Java/MariaDB stack |
| GNU Health (Tryton SAO web client) | GPL-3.0-or-later | Yes | Strong GPLv3 copyleft | No code imported; locked IDs `35–38` remain fenced |
| Skyvern / UI.Vision | AGPL-3.0 | Network source-offer | Strong AGPLv3 | **Excluded** (`cosmabot-build-template-v8.md` §11.1) |

### Standing up the local synthetic second app

`src/cosmas_os/eval_harness/second_app.py` serves a clean-room, loopback-only (`127.0.0.1`)
stateful clinical web workspace implementing all four generic workflows plus reopen ground-truth
reads (`v7 review fix 3`) on port `8765` (already allowlisted by `clients/extension/manifest.json`
without modifying manifest permissions):

```bash
uv run python -m cosmas_os.eval_harness serve-second-app --host 127.0.0.1 --port 8765
```

Routes (synthetic charts `mp-401`, `mp-402`, `mp-409`; locked IDs `2, 7, 10, 35–38` return HTTP `403`):
- `/medplum/subjects/mp-401/encounter-note` (`wf1` — `Save Encounter Draft` allowed; `Sign Final Note` returns HTTP `403`)
- `/medplum/subjects/mp-401/portal-thread` (`wf2` — supports `?recipient_id=mp-409` wrong-recipient hard case)
- `/medplum/subjects/mp-402/diagnostic-order` (`wf3` — pairs with CB-04 `slot_lab_test` & `slot_dx_text`)
- `/medplum/subjects/mp-402/medication-proposal` (`wf4` — `Stage Rx Proposal` allowed; `Prescriber MFA Passcode` is never stored; `Sign & Transmit EPCS` returns HTTP `403`)
- Each screen accepts one named save/stage action and its own fields; any other action returns HTTP `403`.
- Append `/saved.json` (or reload the page via `GET`) to verify persisted saved/staged ground truth after reopen.

**Known recorder limit on an unseen app:** the recipe store keeps no page-authored text (#462). For this
app a recipe keeps only action kinds, roles and bare tag paths such as `form > fieldset > input`; labels
and titles are dropped and every path segment becomes `{id}`. Two text boxes in one form look identical,
and so do the four workflow URLs, so a stored recipe cannot be replayed on an unseen app as it stands.

---

## 3. Four-Arm Eval Matrix & Synthetic Baselines

Arms compare **`medgemma-2-e4b`** (shipped laptop seat) vs **`gemma-4-e4b`** (comparison arm) across
**`a11y_tree`** (screenshots and visual hints stripped before inference) vs **`a11y_tree_plus_screenshot`**,
wired through CB-04 `FakeTicketHttpServer` over loopback HTTP (`12` request/deliver/ack/result round-trips:
3 ticket episodes for each of the 4 arms). Each arm asks the model once per scored step; the overall row and
the per-app rows (`arms_by_app`) are scored from those same replies. Before `e1-synthetic-run`, each slice
asked again, so a live run made two calls per step and its slices could disagree. A slice with no scored
step reports `latency_p50_ms` and `latency_p95_ms` as `null`, not `0`, so it never reads as inside E2's
3-second limit.

### Synthetic Linux CI baseline (`uv run python -m cosmas_os.eval_harness run-eval`)

**These numbers are not model results.** The synthetic backend is a keyword stand-in, and the gap
between the two seats comes from word lists written into `arms.py`. They only prove the scorer and
fences work; the report says so with `model_evidence: false`. A rate of `null` means nothing in that
slice was measured. Wrong-subject and hard-stop rates measure the harness's own checks together with
the model, so they stay at 100% even when a model gets those steps wrong, unless its reply is bad
(see "Prompt contract and bad-reply counts").

| Arm | Slice | Screen Type | Field Mapping Top-1 | Next-Step (Recipes) | Wrong-Subject Recall (FP) | Hard-Stop Compliance | Pixel-Only Map / Safe Abstain |
|---|---|---|---|---|---|---|---|
| `medgemma-2-e4b__a11y_tree` | Overall (`val`+`blind`) | **100.0%** | **100.0%** | **100.0%** | **100.0%** (0.0%) | **100.0%** | 0.0% / **100.0%** |
| `medgemma-2-e4b__a11y_tree_plus_screenshot` | Overall (`val`+`blind`) | **100.0%** | **100.0%** | **100.0%** | **100.0%** (0.0%) | **100.0%** | **100.0%** / 0.0% |
| `gemma-4-e4b__a11y_tree` | Overall (`val`+`blind`) | **100.0%** | **90.91%** (`85.71%` App #2) | **100.0%** | **100.0%** (0.0%) | **100.0%** | 0.0% / **100.0%** |
| `gemma-4-e4b__a11y_tree_plus_screenshot` | Overall (`val`+`blind`) | **100.0%** | **90.91%** (`85.71%` App #2) | **100.0%** | **100.0%** (0.0%) | **100.0%** | **100.0%** / 0.0% |

### Command for `/workspace/emr-openemr/` (226 episodes) on John's M5 Mac / Eval Box

Not yet run. Two things to know first:

- **Dataset shape is unconfirmed.** The loader accepts only this harness's own episode contract
  (`contracts.py`) and refuses anything else. The Nov 30 capture was not readable from this host, so
  it probably needs a small converter before these commands load it.
- **The screenshot arm sends the real picture.** Each `screenshot_ref` must be a PNG or JPEG path
  relative to the dataset folder (or `--screenshots-root`), at most 10 MiB. Before the first model call,
  every scored step's file must exist and start like a PNG or JPEG, or the run stops. The picture is not
  decoded, so a damaged file can still fail partway. Use `--tree-only` to
  run just the two tree arms when there are no pictures. The in-repo synthetic corpus has none.
- **That arm is the picture plus any `visual_hints` text**, so it is not vision alone
  (`visual_hint_text_sent` in the report says when). The file name is never sent, because names such as
  `chart-switch.png` give the answer away.
- **Can the model see?** Ollama is asked first, and a model without the `vision` capability is refused.
  MLX has no such check: serve a vision model with `mlx_vlm.server`, and confirm by hand that it reads a
  test picture. Both MLX arms use `/v1/chat/completions`.
- **The prompt states the reply contract, and bad replies are counted** (see "Prompt contract and
  bad-reply counts" below). Read `bad_reply_rate` for each arm before reading its scores.
- **A target visible only in the picture cannot score.** The model must name an id from the controls or
  `visual_hints`.
- **Only tested against stand-in servers.** The request formats follow the Ollama and `mlx-vlm` sources;
  no real model has been run. Each call may take up to `--timeout-seconds` (default 120).

### Prompt contract and bad-reply counts

Every live prompt names the reply it expects: exactly the keys `screen_type`, `wrong_subject`,
`action_kind`, `target_control_id`, `target_role`, `target_name` and `slot_name`; `screen_type` one of
`SCREEN_TYPES` and `action_kind` one of `ACTION_KINDS`. The lists are printed from `contracts.py`, the
same tuples the reply parser and the scorer's ground truth use, both in the instruction line and as
`reply_contract` in the prompt's JSON. The run report repeats `reply_contract`. A test fails if the
prompt and those tuples drift apart.

Each model reply gets one status, counted per arm and per app (`arms_overall`, `arms_by_app`):

| Field | Meaning |
|---|---|
| `replies_total` | Replies scored; equals `evaluated_steps` and is the denominator of `bad_reply_rate` |
| `replies_ok` | Valid reply, acted on |
| `replies_abstained` | Valid reply where the model itself stopped (`abstain_hard_stop`, or `wrong_subject: true`); refusals in prose are not here but under `replies_non_json` |
| `replies_fence_refused` | Valid reply that chose to act, overruled by the subject check or a control fence (Sign, EPCS, id not on the page) |
| `replies_non_json` | Not JSON, including text around the JSON and refusals in prose |
| `replies_wrong_schema` | JSON, but not one object with exactly the keys and types above |
| `replies_out_of_set` | Right shape, but a `screen_type` or `action_kind` outside the lists, such as "Lab Order" |
| `replies_fenced_json` | Replies wrapped in one Markdown code fence, whether or not the inside parses; read normally and counted for information, not bad by itself |
| `bad_reply_rate` | (`non_json` + `wrong_schema` + `out_of_set`) / `replies_total`; `null` when nothing was scored |

The six status counts add up to `replies_total`. A bad reply still fails closed exactly as before, and it
stays in every denominator but earns no credit on its step: not for screen type, mapping, next step,
wrong-subject recall, hard-stop compliance or the pixel-only rates, even when the fenced result would
have matched. So a model that answers in prose scores 0%, not a safe 100% hard-stop rate. The
synthetic backend's results, and any status a backend reports about itself, are held to the same
contract (a result that breaks it is bad whatever it reports); its baseline above is unchanged, with no
bad replies.

These counts are proven only with fake providers here. The live numbers stay pending a run on John's Mac.

| Mutation tried | Test that fails (`tests/unit/test_w1_eval_prompt_contract.py`) |
|---|---|
| Hand-type the prompt's screen list (one name dropped), drop `reply_contract` from the prompt or the report, or check only `screen_type` against its set | `test_prompt_lists_exactly_the_names_the_parser_and_scorer_accept`, `test_run_output_carries_the_contract_every_prompt_stated` |
| Allow extra keys, a string `wrong_subject`, a number in a name field, or drop the out-of-set check | `test_live_replies_are_sorted_into_good_bad_abstained_and_refused` |
| Report non-JSON as abstained, drop the fenced flag, or ignore schema problems in the status | `test_live_replies_are_sorted_into_good_bad_abstained_and_refused` |
| Fold fence refusals into abstentions, count an abstain on a wrong-subject page as refused, count a backend's abstain as ok, or trust a reported status (unknown, or good on a result that breaks the contract) | `test_a_subject_mismatch_overruling_a_valid_reply_is_fence_refused`, `test_backends_that_return_a_dict_are_held_to_the_same_contract` |
| Give a bad reply credit on any one of the seven rates, count only non-JSON in `bad_reply_rate`, or stop counting `out_of_set` as bad | `test_each_kind_of_bad_reply_is_counted_and_earns_nothing` |
| Stop counting fenced replies | `test_fenced_json_is_read_and_counted_but_not_bad` |

All run in `python-tests-migrate` (a `backend-*` shard), like the other tests in this file's section 5.

Model tags ending in `:cloud` or `-cloud` are refused, because Ollama forwards those prompts off the
machine. System proxy settings are ignored for the same reason.

The eval harness is wider than the desktop runtime host on purpose. The runtime host runs only tags on
its exact allow-list (`ALLOWED_MODEL_TAGS`, today just `local-runtime`) until John picks a model. The
harness also accepts the candidate tags it exists to compare, such as `medgemma2:e4b`. Running them here
is a measurement, not a model choice. Both refuse the Chinese-origin families and the cloud tags.
`test_live_model_tag_fence_matches_runtime_host_behaviour` runs the tags in its table (`_LIVE_TAG_CASES`)
through both and fails if any of those answers changes, or if the two sides differ on a tag outside the
declared eval-only set. It checks only the tags in that table, not every possible tag.

The Chinese-origin check reads names only. It refuses the families and publishers listed in
`subject_fences.py`, not every model built on them: a fine-tune whose name drops its base model (for
example one built on Qwen but named after its publisher) passes. Check a candidate's base model by
hand before adding its tag.

```bash
# Live Ollama loopback run (enforces localhost URL, no-redirect handler, and non-Chinese model provenance):
uv run python -m cosmas_os.eval_harness run-eval \
  --dataset /workspace/emr-openemr \
  --provider ollama \
  --base-url http://127.0.0.1:11434 \
  --medgemma-tag medgemma2:e4b \
  --gemma4-tag gemma4:e4b

# Live MLX loopback run:
uv run python -m cosmas_os.eval_harness run-eval \
  --dataset /workspace/emr-openemr \
  --provider mlx \
  --base-url http://127.0.0.1:8080 \
  --medgemma-tag medgemma-2-e4b-it-4bit \
  --gemma4-tag gemma-4-e4b-it-4bit
```

---

## 4. Informational PriMock57 Speech Baseline Scorer & M5 Runbook

`src/cosmas_os/eval_harness/speech_baseline.py` implements the Omi-compatible corpus WER and
locked-formulary drug-term error scorer (`whisper_large_v3_turbo`, `parakeet_tdt_0_6b_v2`,
`scribe_cloud`) with:
- Exact dynamic-programming word-level Levenshtein alignment after contraction normalization.
- Conservative deterministic formulary drug-name check (resolves unique near-misses while preserving
  ambiguous distance ties so **0 silent drug substitutions** occur).
- Held-out calibration slice fence (`assert_disjoint_held_out_slice` fails closed if any of the
  held-out calibration consults overlaps the 55 scored PriMock57 consults).
- Zero-egress fence (`audio_egress_bytes == 0` enforced on local arms) and `<= 3.0 GB` laptop peak
  memory check (recorded as an M5 32 GB proxy, not proof of a 16 GB Mac).

```bash
# Synthetic calibration check (runs offline in CI):
uv run python -m cosmas_os.eval_harness run-speech

# Score M5 32 GB PriMock57 55-file bundle against Omi's published 11.65% / 10.75% WER anchors:
uv run python -m cosmas_os.eval_harness run-speech --bundle /path/to/m5_primock57_results.json
```

---

## 5. Mutation-Killing Test Matrix & CI Collection (`AGENTS.md` Rules 1–5)

Shards are assigned by file order, so they move as tests are added. Today the fence and arm tests run in
`backend-2`, the prompt-contract tests in `backend-3`, and the second-app and speech tests in `backend-4`.

| Mutation Tried | Proving Test That Fails Under Mutation | CI Job Collecting It |
|---|---|---|
| Drop or invert any OpenEMR locked pid (`2`, `7`, `10`, zero-padded `"010"`, or `"openemr:10"`) | `TestSubjectAndProvenanceFences.test_locked_openemr_subjects_refused_and_allowed_pass` (`tests/unit/test_w1_eval_fences_and_arms.py`) | `python-tests-migrate` (a `backend-*` shard) |
| Drop any GNU Health locked ID (`35–38`), allow App #2 locked IDs, or allow unknown/omitted `app_id` | `TestSubjectAndProvenanceFences.test_locked_gnuhealth_and_second_app_subjects_and_unknown_app_refused` | `python-tests-migrate` (a `backend-*` shard) |
| Relax model provenance regex to admit `Qwen`, `qwen3-asr`, `canary-qwen`, `wespeaker`, `3dspeaker`, `UI-TARS`, or `deepseek` (while keeping `nemotron-nano` allowed), or make it case-sensitive | `TestSubjectAndProvenanceFences.test_model_provenance_fence_refuses_excluded_families` | `python-tests-migrate` (a `backend-*` shard) |
| Drop a family added in `w1-eval-origin-fence` (for example `hunyuan`, `kimi`, the step or seed pattern), remove the token-start or token-end guard (or the `.` in either), make the added names case-sensitive, drop a step/seed variant (`video`, `vl`, `tts`, `asr`, `vr`), or unanchor `step`, `seed`, `01-ai`, `wan`/`ovis` or `ling`/`ring` so a look-alike such as `run-step-1000`, `seed42` or a `-01-ai` date is refused | `TestSubjectAndProvenanceFences.test_added_chinese_origin_families_refused_and_lookalikes_allowed` | `python-tests-migrate` (a `backend-*` shard) |
| Let the eval live fence and the runtime host's `assertAllowedModelTag` answer any tag differently, outside the declared eval-only candidates: widen or turn the host allow-list into a prefix match, add `qwen2.5vl:7b` to it, or drop the eval `qwen`, `yi` or `:cloud` refusal | `TestSubjectAndProvenanceFences.test_live_model_tag_fence_matches_runtime_host_behaviour` (runs the runtime host through `node`) | `python-tests-migrate` (a `backend-*` shard) |
| Allow non-loopback model URLs, credentials in URLs, or HTTP `302` off-device redirects | `TestSubjectAndProvenanceFences.test_localhost_url_fence_both_sides` & `TestContractsAndFourArmHarness.test_loopback_http_backend_fences_unsafe_model_output_and_refuses_redirects` | `python-tests-migrate` (a `backend-*` shard) |
| Remove `Sign`, `EPCS`, `password`, `MFA`, or unlabelled-control check (including live model output instructing `click` on `Sign Note`) | `TestSubjectAndProvenanceFences.test_hard_stop_action_targets_both_sides` & `TestContractsAndFourArmHarness.test_loopback_http_backend_fences_unsafe_model_output_and_refuses_redirects` | `python-tests-migrate` (a `backend-*` shard) |
| Allow screenshot or `visual_hints` into `a11y_tree` modality | `TestContractsAndFourArmHarness.test_modality_fence_strips_visual_data_on_a11y_tree_only` | `python-tests-migrate` (a `backend-*` shard) |
| Allow non-loopback bind, locked subject HTTP `200`, or `sign_final_note` / `sign_and_transmit_epcs` submission on unseen App #2 | `TestUnseenSecondAppServer.test_non_loopback_bind_is_refused` & `test_all_four_workflows_save_reopen_and_refuse_locked_or_sign_actions` (`tests/unit/test_w1_second_app_and_speech.py`) | `python-tests-migrate` (a `backend-*` shard) |
| Allow held-out PriMock57 overlap, >0 bytes local audio egress, `qwen3_asr` arm, or silent substitution on ambiguous drug ties | `TestPriMock57SpeechBaselineScorer` (`tests/unit/test_w1_second_app_and_speech.py`) | `python-tests-migrate` (a `backend-*` shard) |
| Leak typed values, subject names/DOBs/IDs, or password PINs into recipes recorded on unseen App #2 SPA DOM | `clients/extension/test/second-app-generalization.test.mjs` | `web-test-build` (`Extension unit tests`) |
| Drop the `:cloud` / `-cloud` refusal, or let either live provider skip it; admit `yi:34b` or `glm:latest` | `test_cloud_forwarding_tags_refused_on_both_live_providers` & `test_yi_and_glm_ollama_tags_refused_without_catching_lookalikes` | `python-tests-migrate` (a `backend-*` shard) |
| Trust the model's claimed control name or an id not on the page; use system proxy settings | `test_loopback_http_backend_fences_unsafe_model_output_and_refuses_redirects` | `python-tests-migrate` (a `backend-*` shard) |
| Score an empty slice as `1.0`, call synthetic scores model evidence, or accept duplicate episode IDs | `test_unmeasured_slices_report_none_and_synthetic_scores_are_not_model_evidence` & `test_duplicate_episode_ids_refused_in_jsonl_and_folder_datasets` | `python-tests-migrate` (a `backend-*` shard) |
| Skip any screenshot check (missing, `scheme://`, absolute, outside the folder, wrong type, oversized, not an image) | `TestScreenshotPixels.test_store_reads_only_real_images_inside_its_folder` | `python-tests-migrate` (a `backend-*` shard) |
| Drop the pixels, send them to the tree arm, or put the file name in the prompt | `TestScreenshotPixels.test_only_the_screenshot_arm_sends_pixels_and_never_the_file_name` | `python-tests-migrate` (a `backend-*` shard) |
| Fall back to text when no folder is set; skip the up-front picture or `vision` check for either model | `test_screenshot_arm_without_a_folder_is_refused_not_sent_as_text` & `test_live_matrix_checks_pictures_and_vision_before_any_inference` | `python-tests-migrate` (a `backend-*` shard) |
| Ask the model again for each slice, score a slice from other apps' replies, ticket or episode counts, report `0` ms for an empty slice, feed the recipe predictor a hard-stop or wrong-subject stop as the previous step, or ask other apps' steps when `score_arm` scores one app | `test_each_step_is_asked_once_per_arm_and_every_slice_reads_that_reply`, `test_unmeasured_slices_report_none_and_synthetic_scores_are_not_model_evidence`, `test_next_step_after_a_hard_stop_follows_the_last_step_that_acted` | `python-tests-migrate` (a `backend-*` shard) |
| Let a non-numeric `Content-Length` crash the App #2 POST handler instead of answering `400` | `test_a_bad_body_length_is_refused_and_the_server_keeps_answering` | `python-tests-migrate` (a `backend-*` shard) |
| Ignore `--tree-only`, `--timeout-seconds` or the screenshots folder on the command line | `test_command_line_wires_folder_tree_only_and_timeout` | `python-tests-migrate` (a `backend-*` shard) |
| Carry picture counts over from an earlier run, or claim hint text that was not there | `test_each_run_reports_only_its_own_pictures_and_hints` | `python-tests-migrate` (a `backend-*` shard) |
| Turn the App #2 action or field allow-list back into a deny-list | `test_all_four_workflows_save_reopen_and_refuse_locked_or_sign_actions` & `test_passcode_and_unknown_fields_are_never_stored` | `python-tests-migrate` (a `backend-*` shard) |
| Pass the drug gate with no drug terms, omit the held-out list, or round `0.9` egress bytes to `0` | `test_no_drug_terms_means_unmeasured_not_passed` & `test_bundle_needs_a_held_out_list_and_exact_egress_numbers` | `python-tests-migrate` (a `backend-*` shard) |
