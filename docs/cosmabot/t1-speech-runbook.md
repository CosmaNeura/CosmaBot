# T1 speech benchmark

[Build template §3](cosmabot-build-template-v8.md#3-transcription-and-speaker-labels-v7-grok-runs-il-retrieved-2026-12-08-reframed-by-johns-dec-8-answers) defines the experiment and proposed thresholds. The Linux harness uses invented turns and deterministic fake recognizers. Its text previews are for scoring. Each arm preserves its Parakeet lines, and every finding is preliminary. P1 scores the original lines, P2 scores the boosted lines, and P3 scores a verified term-only projection of the boosted lines.

## Reproduce the Linux checks

Run from the repository root.

```bash
uv sync --extra dev --extra efax-inbound --extra mcp --extra calendar-import
uv run ruff check src tests
uv run pyright src
uv run pytest -q tests/unit/test_t1_speech.py
uv run python -m cosmas_os.speech_t1 fixtures/synthetic/t1/unmeasured.json
uv run python scripts/check-backend-local.py --suite backend-1 \
  --postgres-bin "$(pg_config --bindir)" --pytest-timeout 3600 --stack-dump-after 300
```

Synth CI collects the test module through the `backend-1` matrix job at this head. The test fixture passes an opaque synthetic audio stand-in to the fake recognizers. The empty receipt reports all 12 rows missing.

## Collect Mac and phone evidence

The separate iOS harness and model drivers are open hardware work. This checkout can validate their exported aggregate receipt with the following exact commands once they have produced it.

```bash
xcodebuild -version
xcrun devicectl list devices
sysctl -n hw.memsize
sysctl vm.swapusage
uv run python -m cosmas_os.speech_t1 "$PWD/t1-pro-iphone-receipt.json" > t1-pro-iphone-scorecard.json
# Optional iPhone 12 run uses its own receipt and the 6-bit Sortformer.
uv run python -m cosmas_os.speech_t1 --iphone12 "$PWD/t1-iphone12-receipt.json" > t1-iphone12-scorecard.json
```

1. On an iPhone 15 Pro or newer on iOS 26, run streaming Parakeet EOU and final TDT v3 with Sortformer v2/v2.1. Compare against the same Parakeet words with pyannote segmentation and TitaNet or ECAPA embeddings. If the swapped embedding cannot run on the phone, record it as an M5 arm. Apple SpeechTranscriber is a live-text reference. Run audio at real-time speed and replay the five microphone visits both unlocked and locked. Measure the 30-minute device run and zero audio egress. Keep the 16 GB claim open after the M5 proxy.
2. Pin one scored PriMock57 manifest of 55 consults across arms, including cloud, and keep the calibration split disjoint. The template calls for ten held-out consults outside those 55, while PriMock57 has 57 in total. Record the actual disjoint calibration source before tuning. Use Fareez only for role stress when authorized by its data terms. Score the separate invented two- and three-speaker visits, dictation, and cloud comparison as specified in §3.7.
3. On the M5, run P1 with MedASR and the 6-gram on clinician clips and the uncut mix. Supply the mix as text to an alignment adapter that projects onto the Parakeet lines. Run P2 with the uppercase formulary phrases on Parakeet's Python path. Run P3 on the boosted lines with three MedGemma samples per flagged term, the synthetic chart meds, and independent verification of the cited line and term. Measure the same references across arms. Previews consider only term changes that preserve the surrounding words. Their scores do not approve transcript changes.
4. During VAD comparisons, keep the runtime and weights fixed and run Silero, WebRTC, MarbleNet and segmentation-only. During runtime comparisons, keep the input, weights and VAD policy fixed and run sherpa-onnx, FluidAudio and FluidAudio with Silero absent where supported. Keep each device's results separate and report unsupported arms as missing. Record build versions, corpus digest and weight identifiers alongside the measurements. Row 11 keeps accuracy ahead of latency and memory, with a minimum improvement before a flagged component can win. The harness allows less than 2 percentage points of false-speech regression, using the proposed missed-speech tolerance for both detection errors.
5. Put aggregate results in the receipt. Under `phone`, use the metric keys printed by the empty scorecard. Rates use fractions, latency uses seconds, and memory uses decimal GB. Use 0 or 1 for `locked_continues` and record battery consumed in percent over 30 minutes. Under `races.vad` and `races.runtime`, add `peak_cap_gb` (1.5 phone, 3 M5) and a `measured` map keyed by component ID from `race.py`. Each measurement contains `wer`, `missed_speech`, `false_speech`, `first_text_s`, `note_ready_s`, and `peak_gb`. Under `pairing`, add `P1-regions`, `P1-mix`, `P2`, and `P3`. Use each arm's metric keys from the empty scorecard. P1 word and term errors must equal their baseline values because P1 only flags disagreements. Supply DER and its collar, word attribution and role error separately, including role error from the arrival-order negative control. Omit a metric when evidence is missing.

The Week 1 scorer is on `work/w1-eval-harness-app2`. After it lands, pass its `normalize_asr_words` and `word_edit_counts` into `corpus_error` for WER. For row 12, pass a tokenizer that returns only terms from the same locked drug, dose and condition list for every arm. Align role labels to reference turns without speaker-role remapping. A visit with no scored words or terms has no rate. An arm with no required observations has no proposed pass.
