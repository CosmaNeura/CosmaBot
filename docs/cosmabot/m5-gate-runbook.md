# M5 gate runbook: E0 and E1 runs on John's Mac

Paste this whole page as the prompt to the coding agent on the Mac, or follow it by hand. It runs the checks that only the M5 can run, and ends with one file, `m5-results.tgz`, to attach to the `m5-gate-runbook` card. John approved these runs on his Mac on December 22, 2026. The results are evidence for John's E0 and E1 decisions, not the decisions.

## For John, before pasting

1. **Restart the Mac**, so swap starts near zero. Open only a Terminal and the coding agent.
2. **Quit the Ollama menu-bar app** if it starts by itself. The runbook starts its own copy.
3. **Stay nearby.** Four short blocks marked **JOHN** need your password. Run them in your own Terminal window.
4. **Answer this line.** The December 17 run deleted its temporary model import, so the 4-bit build may be gone. The weights should still be on the Mac.

   > May the agent repeat the December 17 int4 import of the MedGemma 2 E4B weights already on this Mac, if no 4-bit build is found? **NO** (change to YES to allow it)
5. **Fill in this line to include sign-in.** The run can also check what a sign-in build sends to Clerk, CosmaBot's sign-in service. It needs the [extension's development settings file](../../clients/extension/README.md#build), and you to sign in once in step 4 with a CosmaBot **development** test account. Without it, the run uses a build that cannot sign in, and the Clerk check stays open.

   > Full path of the extension's development settings file on this Mac: **NONE**

## Rules for the agent

- Synthetic data only. Never open OpenEMR patients 10, 2 or 7, or GNU Health 35 to 38.
- Never download, choose or change a model. If a named model is missing, stop that step and say so.
- Do not edit the repository, push, or sign in to anything. Only John signs in. Never print, copy or open the settings file from line 5; only pass its path. Do not change a script to make a step pass.
- A step that prints `NOT PASSED` is a result. Keep its file and go on. If a step cannot run, write one line in `notes.md` saying why, and go on. Only steps 1 and 2 stop the whole run.
- Nothing in `raw/` leaves the Mac. It holds packet captures and logs.
- **Never open, print, search, copy or attach `raw/run-netlog.json`**, even to look into a failure. After John signs in, it holds the test account's password. It should exist only while the joint run is going. If you find it at any other time, delete it unread and say so in `notes.md`.
- Run the blocks with `bash`, in order. Each one is safe to paste into a new shell.

## 1. Preflight

The run tests one exact commit, `5d669451e3a6943e942cc0ba96924a2b6c7fe098`, the code this runbook was reviewed against. Later merges to `main` do not change what is tested and do not stop the run. Only the four helper scripts come from the latest `main`, because they were added after that commit. They are checked by hash.

```bash
RUN="$HOME/cosmabot-m5-run"
[ ! -e "$RUN" ] || { echo "STOP: $RUN exists. Move it away first."; exit 1; }
mkdir -p "$RUN/raw"
cat > "$RUN/raw/helpers.sha256" <<'SUMS'
86292c2068662f44678e22cdd8fddc1bb1c79388fcc248d55901fa62a41e178a  scripts/cosmabot/m5-collect-results.sh
6d8c073d02c57057e18c30a16098507938d70195af24c40a99574155379bd4d9  scripts/cosmabot/m5-dataset-shape.py
ef3484a8b60e8809222d2a21a7a062d631dfe3328938b0081d63c8bc691d6da8  scripts/cosmabot/m5-fit-check.py
6fc632868d30d5682fe12a3562d8d3eb241d13fd951f7d9303bcaebe1664f184  scripts/cosmabot/m5-joint-egress.mjs
SUMS
cat > "$RUN/env.sh" <<'ENV'
PINNED=5d669451e3a6943e942cc0ba96924a2b6c7fe098
RUN="$HOME/cosmabot-m5-run"
REPO="$RUN/raw/CosmaBot"
OLLAMA_URL="http://127.0.0.1:11434"
export UV_FROZEN=1   # use the pinned commit's uv.lock as it is
cd "$REPO" || { echo "STOP: no checkout at $REPO"; exit 1; }   # never run git in some other folder
# The whole checkout must be the pinned commit, with nothing changed or added but the helpers.
check_code() {
  if [ "$(git rev-parse HEAD)" = "$PINNED" ] &&
    CHANGES=$(git status --porcelain --untracked-files=all -- . ':!scripts/cosmabot/m5-*') && [ -z "$CHANGES" ]; then
    echo "tested code: exactly $PINNED"
  else
    echo "tested code: CHANGED"
  fi
  if shasum -a 256 -c "$RUN/raw/helpers.sha256"; then echo "helper scripts: as reviewed"; else echo "helper scripts: CHANGED"; fi
}
start_ollama() {
  OLLAMA_HOST=127.0.0.1:11434 OLLAMA_NO_CLOUD=1 OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_NUM_PARALLEL=1 \
    nohup ollama serve >>"$RUN/raw/ollama.log" 2>&1 &
  echo $! >"$RUN/raw/ollama.pid"
  for _ in 1 2 3 4 5 6 7 8 9 10; do curl -fs "$OLLAMA_URL/api/version" >/dev/null && return; sleep 1; done
  echo "Ollama did not start"; return 1
}
stop_ollama() { kill "$(cat "$RUN/raw/ollama.pid")"; sleep 3; }
ENV
touch "$RUN/notes.md"
git clone --no-checkout https://github.com/CosmaNeura/CosmaBot.git "$RUN/raw/CosmaBot"
source "$RUN/env.sh"
git checkout --detach "$PINNED"
git checkout origin/main -- 'scripts/cosmabot/m5-*'
```

```bash
source "$HOME/cosmabot-m5-run/env.sh"
{
  echo "main when cloned: $(git rev-parse origin/main)"
  check_code
  echo "model: $(sysctl -n hw.model), $(sysctl -n machdep.cpu.brand_string)"
  echo "memory bytes: $(sysctl -n hw.memsize)"
  echo "macOS: $(sw_vers -productVersion)"
  echo "free disk: $(df -h "$HOME" | awk 'NR==2 {print $4}')"
  echo "swap: $(sysctl -n vm.swapusage)"
  echo "gpu limit: $(sysctl -n iogpu.wired_limit_mb)"
  echo "ollama: $(ollama --version 2>&1 | tail -1)"
  echo "node: $(node --version)  uv: $(uv --version)"
} | tee "$RUN/preflight.txt"
lsof -nP -iTCP:11434 -iTCP:8765 -sTCP:LISTEN && echo "STOP: a port is in use"
```

**Stop here** if it prints `CHANGED`, if a port is in use, if a tool is missing, if Node is older than 24, or if less than 20 GB of disk is free. `helper scripts: CHANGED` usually means this page is older than `main`: start again with the page now on `main`. If that prints it too, or for `tested code: CHANGED`, say so on the card. It needs a new review, not a workaround.

```bash
source "$HOME/cosmabot-m5-run/env.sh"
uv sync --extra dev
./scripts/install-client-deps.sh
SETTINGS=""   # the path from John's line 5, or empty for NONE
if [ -n "$SETTINGS" ]; then
  COSMABOT_EXTENSION_ENV_FILE="$SETTINGS" node clients/extension/build.mjs | tee -a "$RUN/preflight.txt"
else
  node clients/extension/build.mjs --unconfigured | tee -a "$RUN/preflight.txt"
fi
grep -q '^Built ' "$RUN/preflight.txt" || echo "STOP: the extension did not build"
python3 clients/desktop/watch-raw/install-mac.py --chrome-for-testing
APP=$(find "$RUN/raw/chrome" "$HOME/.cache/puppeteer" -type d -name 'Google Chrome for Testing.app' 2>/dev/null | head -1)
[ -n "$APP" ] || APP=$(mdfind "kMDItemCFBundleIdentifier == 'com.google.chrome.for.testing'" | head -1)
CHROME="$APP/Contents/MacOS/Google Chrome for Testing"
echo "CHROME=\"$CHROME\"" >>"$RUN/env.sh"
"$CHROME" --version | tee -a "$RUN/preflight.txt"
```

**Stop here** too if the extension did not build. The build refuses a Box API address other than `http://127.0.0.1:<port>`, and a wrong settings file. The last line must print a Chrome for Testing version. The December 17 run used this browser, because normal Chrome no longer loads an unpacked extension from the command line. If the agent knows where the December 17 copy is, set `CHROME` in `env.sh` to it. If there is none, run `npx @puppeteer/browsers install chrome@stable --path "$HOME/cosmabot-m5-run/raw/chrome"` and repeat the block.

## 2. Find the model

The gates name **MedGemma 2 E4B, 4-bit** ([template line 478](cosmabot-build-template-v8.md#L478)).

```bash
source "$HOME/cosmabot-m5-run/env.sh"
start_ollama
ollama list
```

- Pick the MedGemma 2 **E4B** entry. Do not use the 26B, a `cloud` tag, or plain Gemma.
- If there is none and John's line above says YES, repeat the December 17 int4 import from the local weights. Copy the exact command and the weights folder into `notes.md`.
- If there is none and the line says NO, or the weights are not on the Mac, **stop the whole run** and say so on the card.

Put its full name, as `ollama list` prints it, in the first line below. If `ollama list` also shows **Gemma 4 E4B** (the E1 comparison arm), put that in the second line. If not, leave it empty.

```bash
source "$HOME/cosmabot-m5-run/env.sh"
MEDGEMMA_TAG="FILL IN"
GEMMA4_TAG=""
printf 'MEDGEMMA_TAG="%s"\nGEMMA4_TAG="%s"\n' "$MEDGEMMA_TAG" "$GEMMA4_TAG" >>"$RUN/env.sh"
ollama show "$MEDGEMMA_TAG" | tee -a "$RUN/preflight.txt"
stop_ollama
```

`quantization` must be a 4-bit build (Q4 or int4).

## 3. 16 GB fit check

This is [section 5 of the G1 sheet](g1-spine-verdict.md#5-16-gb-fit-check-not-run-here) as commands. The M5 has 32 GB, so a pass is a proxy, not proof for a 16 GB Mac.

**JOHN**, in your own Terminal:

```bash
RUN="$HOME/cosmabot-m5-run"
echo "before: $(sysctl -n iogpu.wired_limit_mb)" | tee "$RUN/gpu-limit.txt"
sudo sysctl iogpu.wired_limit_mb=10700
echo "during: $(sysctl -n iogpu.wired_limit_mb)" | tee -a "$RUN/gpu-limit.txt"
```

**Agent**, once John says it is set. This opens the invented OpenEMR page with the extension, then runs the MedGemma arm while sampling model size and swap every second:

```bash
source "$HOME/cosmabot-m5-run/env.sh"
start_ollama
python3 -m http.server 8765 --bind 127.0.0.1 --directory clients/extension/fixture >/dev/null 2>&1 &
PAGE=$!
"$CHROME" --user-data-dir="$RUN/raw/fit-profile" --no-first-run --load-extension="$REPO/clients/extension/dist" \
  http://127.0.0.1:8765/openemr-watch.html >/dev/null 2>&1 &
BROWSER=$!
sleep 10
uv run python scripts/cosmabot/m5-fit-check.py --tag "$MEDGEMMA_TAG" --out "$RUN/fit-check.json"
kill $BROWSER $PAGE
stop_ollama
```

It passes when the model peaks at 7.5 GB or less, swap never rises above its starting value, and the median call takes 3 seconds or less. On December 17, Ollama reported 9.9 GB, so a miss here is a real possibility.

**JOHN**, put the limit back. Do this even if the check failed:

```bash
RUN="$HOME/cosmabot-m5-run"
sudo sysctl iogpu.wired_limit_mb="$(awk '/^before:/ {print $2}' "$RUN/gpu-limit.txt")"
echo "after: $(sysctl -n iogpu.wired_limit_mb)" | tee -a "$RUN/gpu-limit.txt"
```

`before` and `after` must match. A restart also clears the limit.

## 4. Joint E0 egress run, and no audio off the Mac

First, the encrypted raw store on the real Keychain and Secure Enclave. This existing test covers tampering, expiry on a short deadline, a killed host and the cleanup sweep:

```bash
source "$HOME/cosmabot-m5-run/env.sh"
node --test clients/extension/test/raw-custody.test.mjs 2>&1 | sed "s#$HOME#~#g" | tee "$RUN/raw-custody.txt"
```

It must report 0 failed and 0 skipped, and list `Mac host enforces encrypted custody` as passed.

One packet capture covers the rest of this step. macOS labels each packet with the process that sent it.

**JOHN**, start the capture and leave the window open:

```bash
sudo tcpdump -i pktap,all -P -U -n -s 256 -w "$HOME/cosmabot-m5-run/raw/egress.pcapng"
```

**Agent**, check that the capture works before relying on it. The request to example.com is known outside traffic:

```bash
source "$HOME/cosmabot-m5-run/env.sh"
curl -sS -o /dev/null https://example.com
sleep 3
tcpdump -nn -r "$RUN/raw/egress.pcapng" -k INPSD 2>/dev/null | grep -m 3 'proc curl:' || echo "STOP: no process labels"
```

If it prints `STOP`, put three lines of the unfiltered output in `notes.md`, ask John to stop the capture, and go to step 5. The label format could not be tested on a Mac before this run.

Now run the extension, the native host and the model together. With a sign-in build, tell John first: near the end the run prints `JOHN: sign in now` and waits up to 5 minutes. Run this block without a short command time limit.

```bash
source "$HOME/cosmabot-m5-run/env.sh"
trap 'rm -f "$RUN/raw/run-netlog.json"' EXIT   # in case the script is killed outright
trap 'exit 130' INT; trap 'exit 143' TERM
start_ollama
ollama cp "$MEDGEMMA_TAG" local-runtime   # a second name for the same files; the host accepts only this name
node scripts/cosmabot/m5-joint-egress.mjs run --chrome "$CHROME" --out "$RUN" \
  --watch-manifest "$HOME/Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts/com.cosmasos.watch_raw.json"
node scripts/cosmabot/m5-joint-egress.mjs control --chrome "$CHROME" --out "$RUN"
```

Then check that Stop also removed the Keychain key:

```bash
source "$HOME/cosmabot-m5-run/env.sh"
security find-generic-password -s com.cosmasos.watch-raw.v1 >/dev/null 2>&1 && LEFT="1 or more" || LEFT=0
echo "keychain items left: $LEFT" | tee -a "$RUN/raw-custody.txt"
```

A browser window opens and works by itself. Do not click in it, except to sign in when asked. The run types invented markers before consent, while recording, while paused, after resuming and after stopping. Then it records once more and uses the side panel's kill switch, which must stop fill and that recording together. It checks that the raw file on disk is encrypted while recording and gone after Stop. It then reads the stored recipe, sends it through the native host to the model, and searches everything Chrome sent for the markers. The control run repeats the page steps with no extension.

**JOHN**, only with a sign-in build: when asked, type the development test account into the CosmaBot side panel in that window and press Sign in. "Local Box unavailable" afterwards is normal, because no Box runs here. The script does not read what you type. Chrome's own log would hold the password, so the script deletes that log, `raw/run-netlog.json`, as soon as it is read, and also if it fails or is stopped early. If the Mac crashed or the Terminal was force-quit, close the test Chrome window and delete that file by hand, unopened.

**Expected outside traffic from the extension:** one host, `https://<name>.clerk.accounts.dev`, and only in a sign-in build. The script takes the exact name from the built extension. It is used for sign-in and to fetch a session token before each Box call. Any other outside request by the extension, or any outside request by the page, even to Clerk, fails the run.

Then the speech arm, with a made-up sentence spoken by the Mac. Use only a speech model that is already on the Mac:

```bash
source "$HOME/cosmabot-m5-run/env.sh"
export HF_HUB_OFFLINE=1
HUB="$HOME/.cache/huggingface/hub"
CLIP="$RUN/raw/clip.wav"
say -o "$CLIP" --data-format=LEI16@16000 "This is an invented visit. The synthetic patient takes ten milligrams of lisinopril."
if command -v parakeet-mlx >/dev/null && [ -d "$HUB/models--mlx-community--parakeet-tdt-0.6b-v2" ]; then
  ARM="parakeet-tdt-0.6b-v2"
  parakeet-mlx "$CLIP" --model mlx-community/parakeet-tdt-0.6b-v2 --output-dir "$RUN/raw/speech" --output-format txt &
elif command -v mlx_whisper >/dev/null && [ -d "$HUB/models--mlx-community--whisper-large-v3-turbo" ]; then
  ARM="whisper-large-v3-turbo"
  mlx_whisper "$CLIP" --model mlx-community/whisper-large-v3-turbo --output-dir "$RUN/raw/speech" --output-format txt &
else
  ARM=""
fi
if [ -n "$ARM" ]; then
  SPEECH=$!
  echo $SPEECH >"$RUN/raw/speech-pids.txt"
  while kill -0 $SPEECH 2>/dev/null; do pgrep -P $SPEECH >>"$RUN/raw/speech-pids.txt"; sleep 0.2; done
  wait $SPEECH && CODE=0 || CODE=$?
  { echo "arm: $ARM"; echo "exit: $CODE"; echo "transcript:"; cat "$RUN"/raw/speech/*.txt; } | tee "$RUN/speech.txt"
else
  : >"$RUN/raw/speech-pids.txt"
  echo "NOT RUN: no local speech model on this Mac" | tee "$RUN/speech.txt"
fi
```

Check that the transcript roughly matches the sentence. If it does not, the arm did not really run.

**JOHN**, press Control-C in the capture window, then:

```bash
sudo chown "$USER" "$HOME/cosmabot-m5-run/raw/egress.pcapng"
```

**Agent**, read the capture:

```bash
source "$HOME/cosmabot-m5-run/env.sh"
stop_ollama
tcpdump -nn -r "$RUN/raw/egress.pcapng" -k INPSD >"$RUN/raw/egress.txt"
node scripts/cosmabot/m5-joint-egress.mjs capture --text "$RUN/raw/egress.txt" --out "$RUN" \
  --pids-file "$RUN/raw/joint-pids.txt" --pids-file "$RUN/raw/speech-pids.txt"
```

`NOT PASSED` with a `false` under `controls` means the capture itself cannot be trusted, not that something leaked. Treat a large `unattributed_packets` count the same way: macOS did not say who sent those.

**What a pass means**

- Ollama, both native hosts (raw store and model) and the speech process sent no packet to anything but this Mac.
- None of the typed text, the password or the page text appeared in anything Chrome sent. The page made no outside request. The extension made none either, except to the Clerk host in a sign-in build.
- With a sign-in build, `chrome_network.clerk` says what went to Clerk: the host, the number of requests, and the bytes sent and received, never contents. The run passes only if both the sign-in and a token fetch were seen. If `clerk` is `null`, the build could not sign in and Clerk traffic was not measured.
- Nothing was recorded before consent, while paused, after Stop or after the kill switch.
- The kill switch ("Stop fill and recording for this session") locked fill out and stopped a live recording, with no way to resume it.
- The raw file held no readable marker while recording, and was gone after Stop.
- The stored recipe held none of the markers, including a password typed just before Stop, and the model answered through the native host.
- No chart fields left either. Section 9.5 allows some, but nothing in the extension sends them yet, so the allowance is not used.

**What it does not show**

- Chrome contacts Google by itself. Compare `external_hosts` in the two Chrome files. A host that appears only with the extension, other than the Clerk host, needs a person to look at it.
- The search finds plain text, UTF-16 and base64. It would miss text that was compressed, encrypted or sent over a WebSocket, which scrambles it. The check for any unexpected outside request by the page or extension covers those, except inside requests to Clerk, where only the text search applies. It does not recognise a screenshot, and Chrome's log does not list peer-to-peer (WebRTC) connections as requests. For those, compare `chrome_for_testing` in `egress-processes.json` with Chrome's known hosts. The extension has no permission to take one.
- The 15-minute expiry is not waited out here. The raw store test uses a short deadline.
- No product code joins the recipe to the host yet ([G1 sheet, Finding A](g1-spine-verdict.md#findings-with-suggested-fixes-no-product-code-changed)). The script makes that handoff, and turns on the pairing that ships off.
- The script uses the kill switch before anyone signs in, when its button is still hidden, so it sends the side panel's own kill message. Stopping a fill in progress is an E3 check.
- The native host stops a model job above 2 GiB of model memory by default, and E4B may need more. If that happens, the script tries once more with a 12 GiB limit and records it. `model_replied_within_product_limits: false` then means the product as shipped could not run this model.

## 5. Shape of the OpenEMR capture

This prints the file layout, key names and value types of 3 episodes from the November 30 capture. It prints no values, and skips any episode whose patient is locked or cannot be read.

```bash
source "$HOME/cosmabot-m5-run/env.sh"
DATASET="/workspace/emr-openemr"
[ -d "$DATASET" ] || DATASET="FILL IN: the folder holding the 226-episode capture"
uv run python scripts/cosmabot/m5-dataset-shape.py "$DATASET" --out "$RUN/dataset-shape.json"
cat "$RUN/dataset-shape.json"
```

Read the output before going on. Key names seen for fewer than 3 patients are already hidden. If any key still looks like data, such as a name, a drug or an ID, delete the file and say so in `notes.md`. If the capture is not on this Mac, write that in `notes.md`.

## 6. E1 harness on the synthetic episodes

The command is from [the eval harness page](w1-eval-harness-and-second-app.md), with the Mac's own model names. The in-repo episodes have no pictures, so only the two accessibility-tree arms can run.

```bash
source "$HOME/cosmabot-m5-run/env.sh"
start_ollama
if [ -n "$GEMMA4_TAG" ]; then
  uv run python -m cosmas_os.eval_harness run-eval --provider ollama --base-url "$OLLAMA_URL" \
    --medgemma-tag "$MEDGEMMA_TAG" --gemma4-tag "$GEMMA4_TAG" --tree-only >"$RUN/raw/e1.json" &&
    sed "s#$HOME#~#g" "$RUN/raw/e1.json" >"$RUN/e1-harness.json"
else
  echo "E1: Gemma 4 E4B is not on this Mac, so the comparison arm was not run. The MedGemma arm is in fit-check.json, measured under the 10,700 MB GPU limit." >>"$RUN/notes.md"
fi
stop_ollama
```

Check that `model_evidence` is `true`. Read `bad_reply_rate` before any score: a bad reply earns nothing. The overall and per-app rows are scored from the same replies, and `null` means not measured. Low scores are a baseline, not a failure.

## 7. Clean up and collect

```bash
source "$HOME/cosmabot-m5-run/env.sh"
start_ollama && ollama rm local-runtime; stop_ollama
{ echo "after the run:"; check_code; } | tee -a "$RUN/preflight.txt"
bash scripts/cosmabot/m5-collect-results.sh "$RUN"
```

If the check now prints `CHANGED`, something edited the code during the run: say so on the card, because the results do not count. `ollama rm local-runtime` removes only the second name; the model stays. The raw store helper and its cleanup job, which runs every 15 seconds, stay installed as they were after December 17. To remove the job, run `launchctl bootout gui/$(id -u)/com.cosmasos.watch-raw-sweep` and delete `~/Library/LaunchAgents/com.cosmasos.watch-raw-sweep.plist`. The script copies the result files into `results/`, writes `manifest.json` with a sha256 for each, and prints the path of `m5-results.tgz`. It refuses anything outside the run folder or in `raw/`, and lists what is missing.

Look through `results/`, then attach `m5-results.tgz` to the card, with one line for each step: passed, not passed or not run. Keep `raw/` on the Mac until John has decided E0, then delete the run folder.

## What comes back and how it's read

| File | Gate line it answers | Read it as |
|---|---|---|
| `preflight.txt` | All | Which Mac, code and model the rest applies to. `tested code: exactly 5d669451…` and `helper scripts: as reviewed` must appear twice, before and after the run |
| `fit-check.json`, `gpu-limit.txt` | E1 "16 GB fit check passes"; G1 "fit check started" | `pass`, then `checks` for the line that failed. `after` must equal `before` in the limit file |
| `raw-custody.txt` | Encrypted raw store lifecycle (data-flow review) | 0 failed, 0 skipped, `Mac host enforces encrypted custody` passed, and `keychain items left: 0` |
| `joint-egress.json` | E0 egress, consent and pause, kill switch, and 0 typed values in the stored recipe; G1 "native host runs MedGemma 2 E4B" | `pass`, then `error`, `watch`, `recipes`, `model` and `chrome_network`. For Finding F, `chrome_network.clerk`: `null` leaves it open |
| `egress-chrome-control.json` | E0 egress | Chrome's own hosts, to compare with `joint-egress.json` |
| `egress-processes.json` | E0 egress for the host and model; E0 "no audio leaves the Mac" | `controls` first, then `pass`. The speech process ID must not be listed with outside packets |
| `speech.txt` | E0 "no audio leaves the Mac" | Whether the arm ran, and its transcript. `NOT RUN` leaves this E0 line open |
| `dataset-shape.json` | E1 "runs end to end on OpenEMR val" | Compare with [contracts.py](../../src/cosmas_os/eval_harness/contracts.py). Any difference means a converter is needed first |
| `e1-harness.json` | E1 baseline numbers for the tree arms, synthetic episodes only. Missing if Gemma 4 E4B is not on the Mac; then the MedGemma arm is `arm` in `fit-check.json` | `model_evidence`, `bad_reply_rate`, then the scores |
| `notes.md` | All | What could not run, and why |
| `manifest.json` | All | Hashes, and the list of missing files |

These runs do not cover the rest of E0 (the frontier and Magisterium payload checks) or E1 (the 226 episodes, the screenshot arms, X1, X2 and X4, and the 26B baseline). They also leave out the iPhone speech tests. E0 still needs John's own sign-off.
