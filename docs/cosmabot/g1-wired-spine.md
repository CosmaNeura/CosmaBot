# G1 Finding A: the wired spine (recorder → recipe → laptop model → ticket)

Card `recorder-to-laptop-model`. Synthetic data only. Off by default.

## 1. What was on `main` before this card (checked 2026-12-24 at `22698376`; line numbers are as of that commit)

- Recorder → recipe is wired: the worker's `finishSession` calls `persistWatchDump` ([worker.mjs:34](../../clients/extension/src/worker.mjs#L34)).
- The extension's only native-messaging caller is the raw custody host `com.cosmasos.watch_raw` ([raw-port.mjs:3](../../clients/extension/src/recorder/raw-port.mjs#L3)).
- The runtime host exists with pairing off by default ([pairing.mjs](../../clients/desktop/runtime-host/pairing.mjs)), model tag `local-runtime` only ([constants.mjs:34](../../clients/desktop/runtime-host/constants.mjs#L34)), and a prompt boundary that passes only action kinds to a non-stub provider ([host.mjs:134](../../clients/desktop/runtime-host/host.mjs#L134)). The shipped entry ([entry.mjs](../../clients/desktop/runtime-host/entry.mjs)) always starts unpaired with the stub provider and has no way to be configured.
- The ticket transport client is off unless `enabled: true` ([flag.mjs](../../clients/desktop/ticket-transport/flag.mjs), flag name `desktop_extension_pairing_enabled`), loopback only, and its docstring names the runtime host as its caller ([transport.mjs:96](../../clients/desktop/ticket-transport/transport.mjs#L96)). No product code calls it.
- The extension has no pairing flag today. `local-profile.json` holds identity only.

## 2. Plan

### 2.1 Flags (all off by default)

| Side | Flag | How it is set | Off means |
|---|---|---|---|
| Extension | `__DESKTOP_PAIRING__` build define | `build.mjs` sets it `true` only when `COSMABOT_EXTENSION_DESKTOP_PAIRING_ENABLED` is exactly `1` at build time | The worker never calls `connectNative` for the runtime host; `finishSession` returns exactly what it returns today |
| Runtime host | existing `pairingEnabled` option | `entry.mjs` reads `COSMABOT_DESKTOP_EXTENSION_PAIRING_ENABLED`; exactly `1` turns it on | Exactly today's entry: unpaired, stub provider, no ticket client |
| Ticket transport | existing `enabled` option | created by the host entry with `enabled: true` only when host pairing is on | Never constructed |

No new native host name, permission, host permission, CSP entry or model tag. The extension manifest already has `nativeMessaging`. The runtime host name `com.cosmasos.desktop.runtime_host.loopback` already exists; registering it on a Mac is a manual step for the Mac run (section 5), not a shipped install path.

### 2.2 Extension: recipe → runtime host

Three new pure modules, so the host never imports chrome-facing code and the worker wiring is testable without Chrome or Clerk:

- `src/recipes/host-metadata.mjs`: `hostRecipeMetadata(recipe)` allows a recipe only if **all** hold: `validateRecipe` passes; `stripPhi(recipe)` deep-equals the recipe (the #462 strip changes nothing, so every `role` is on the strip's role list, every `tag` on its tag list, every `css` a bare tag path with no attribute values or indices, every `url_pattern` already scrubbed); every `screens[].title` is `''`; every `name` is `null`. Anything else is refused and nothing is sent. The output is rebuilt field by field from the schema's keys, never spread from the input. A separate `isHostRecipeId` checks the request id (the stored recipe id): it must fit both the host id pattern and the ticket id pattern, else the recipe is refused.
- `src/recipes/host-relay.mjs`: `createRuntimeHostRelay({runtime, enabled, isHalted, timeoutMs})` returns `{sendRecipe(recipe, recipeId), stop()}`:
  - `enabled !== true` → `{state: 'disabled'}`; `runtime.connectNative` is never called.
  - A generation counter: `stop()` bumps it synchronously and disconnects every open port. `sendRecipe` records the generation at entry and refuses (`halted`) after every await if it changed.
  - `await isHalted()` true → `{state: 'halted'}`. After that await, the final generation check, `connectNative`, port registration and `postMessage` run with no await between them.
  - Metadata refused → `{state: 'refused'}`.
  - One port per recipe: `connectNative('com.cosmasos.desktop.runtime_host.loopback')`, one `model.infer` with `id = recipeId` and `prompt = JSON.stringify(metadata)`.
  - Reply checked strictly: same id, `ok: true`, `kind: 'model.infer'`, `result` exactly `{text: string, provider: string, ticket: {ticket_id, status: 'recorded'}}` with `ticket_id` a string (the host itself checks that it is the configured ticket). Anything else (including a host `ok: false`, an unpaired host, or the host's 16,384-character prompt cap) → `{state: 'host_error'}`. Disconnect before a reply (host not installed, crash) → `{state: 'host_unavailable'}`. Timeout → disconnect, `{state: 'host_error'}`.
  - Success returns only `{state: 'ok', ticketId}`. The model text never leaves the relay. `sendRecipe` never rejects; any thrown error becomes `host_error`.
- `src/recipes/spine-wiring.mjs`: `createSpineWiring({enabled, runtime, fill, storage})` returns `{afterPersist(result, store), guardFill(message, run)}`:
  - `afterPersist`: when `enabled` and `result.stored`, read the row with `result.id` back from the store and call `sendRecipe` without awaiting it, with a `.catch`. When off it returns immediately and touches nothing. It never changes `result`, so `finishSession`'s return is byte-for-byte today's with the flag on or off.
  - `guardFill` (named `beforeFillMessage` in the first draft): on a synthetic-fill `kill`, `pause` or `takeover`, and on `sign-out`, calls `relay.stop()` synchronously, before `fill.request` runs.
  - `isHalted` = `fill.halted()` (killed, paused or manual) or `syntheticFillKilled` in `chrome.storage.session`, so a restarted service worker stays killed.
  - "Pause" here is the fill Pause on the approval panel. A recorder pause cannot apply: a recipe exists only after Stop. A fill pause does not survive a service-worker restart; the panel then shows `available`, which matches.
- `src/approval/worker.mjs` gains a read-only `halted()` accessor. No change to fill behaviour.
- `src/worker.mjs` only constructs `createSpineWiring` with `enabled: __DESKTOP_PAIRING__` and calls its two hooks.
- `build-config.mjs` gains a pure `resolveDesktopPairing(env)`: `true` only for the exact string `'1'`. `build.mjs` defines `__DESKTOP_PAIRING__` from it.

### 2.3 Runtime host: metadata check, provider and ticket hand-off

- `host.mjs` `providerPrompt` uses the same `hostRecipeMetadata` (from `host-metadata.mjs`, as `validateRecipe` is imported today), so the host refuses exactly what the extension refuses. It still passes only action kinds to the provider. Existing test fixtures with a kept title or name (`test-fixtures/recipe-prompt.mjs`) change to the stored shape.
- New `ticket` option on `createRuntimeHost`: `{transport, ticketId}`. `createRuntimeHost` throws `bad_config` if `ticket` is set with the stub provider (the stub skips the prompt check). A request id that does not fit the ticket id pattern is refused with `bad_request` before hand-off. Ticketed `model.infer` creates the ticket directly with no model call (CB-PROTO-4): after the recipe fence, inside the same relay/pairing/close abort signal and under the memory watchdog's `jobSignal`:
  1. stop if the signal is aborted;
  2. `transport.requestTicket({ticketId, idempotencyKey: 'rt-req:' + request.id, signal})`; anything but a schema-valid `ticket.deliver` for that ticket id → `ticket_refused`;
  3. stop if aborted (a kill between request and ack records nothing);
  4. `acknowledgeTicket({ticketId, idempotencyKey: 'rt-ack:' + request.id, deliverIdempotencyKey, signal})`; anything but `ticket.result` with `status: 'recorded'` → `ticket_refused`;
  5. reply `result: {text: '', provider, ticket: {ticket_id, status: 'recorded'}}` (`text` stays an empty string so `isTicketedReply` keeps its shape; no model text is produced).
  The recipe never goes into a ticket message. Limit: if the ack has already reached the ticket source when a Kill closes the port, the ack stays recorded while the extension reports `halted`. Kill stops everything not yet sent; it cannot recall a message already delivered. Keys come from the stored recipe id, so a restarted service worker cannot reuse one.
- `ticket-transport/transport.mjs`: `requestTicket`/`acknowledgeTicket` accept an optional `signal`, passed to `http.request`.
- New `config.mjs` with `createHostFromEnv(env, deps)`; `entry.mjs` calls it. Off unless `COSMABOT_DESKTOP_EXTENSION_PAIRING_ENABLED` is exactly `1`: then it returns exactly today's host (unpaired, stub, no ticket). When on, all are required, else the entry writes one line to stderr and exits 2 (no silent fallback): `COSMABOT_RUNTIME_PROVIDER` in `ollama|mlx`; `COSMABOT_RUNTIME_BASE_URL` (optional; the adapters' loopback check applies); `COSMABOT_TICKET_BASE_URL` (the transport's loopback check); `COSMABOT_TICKET_ID` (ticket id pattern). No env names a model tag; the adapters keep defaulting to `local-runtime` and the allow-list is unchanged. `deps.readMemory` exists only for in-process tests; the entry passes none, so the real platform memory watchdog applies.

### 2.4 What "one ticket out" means here

No product code maps a model reply to a ticket today, and the ticket schema carries only ids and the cloud's fill slots. CB-PROTO-4: ticketed `model.infer` creates the one configured synthetic ticket directly after the recipe fence, with no free-form model call and with `text: ''` in the host reply. The model reply no longer gates the ticket. What, if anything, a model reply should put into a ticket remains a product question only for a future wire-contract change; it is not an open gate on this path.

## 3. Tests (both sides of every fence)

CI jobs: `web-test-build` step "Extension unit tests" runs `clients/extension/test/*.test.mjs`; `desktop-recorder-neutral` runs the runtime-host and ticket-transport tests.

`clients/extension/test/wired-spine.test.mjs` (new). A fake `chrome.runtime.connectNative` whose port is backed by the **real** host (`createRuntimeHost` + `createStdioSession` framing) with a non-stub provider fake and the **real** ticket client against `startFakeTicketLoopbackServer`. The wiring tests use the real `createFillWorker`.

1. Flags off: `afterPersist` and `sendRecipe` never call `connectNative`; no ack recorded; `finishSession`'s result unchanged.
2. Flags on: one stored recipe in → provider called once with the action-kind list only → exactly one ack recorded; the request and ack bodies equal exact expected objects; `{state: 'ok'}`; no canary from the invented session in anything that crossed.
3. Parity table, run through both the extension and the host: an extra key, a kept title, a kept name, `role: "doe"`, `tag: "smith"`, `css` with `[name="jane_doe"]`, `css` with `:nth-of-type(3)`, an unscrubbed `url_pattern` → extension `refused` with `connectNative` never called; host `bad_request` with the provider never called. A stored recipe passes both.
4. Halted before send: killed, paused, takeover, sign-out, kill persisted in session storage with a fresh fill worker → `halted`, nothing sent.
5. Race: `stop()` while the `isHalted` promise is pending → `connectNative` never called. And through the wiring: a kill message arriving while `isHalted` is pending.
6. Kill mid-flight: the provider blocks; kill → port disconnected → host closed → provider aborted; no ack recorded.
7. Host not installed (port disconnects at once) and host crash mid-request → `host_unavailable`, no ack.
8. Malformed host reply (missing ticket, wrong id, extra fields, wrong ticket id) → `host_error`.
9. Mixed flags: extension on, host unpaired → `host_error`, no ack.
10. Ticket source reply that fails the ticket schema (a fake server returning a bad `ticket.deliver`) → host `ticket_refused`, no ack; unknown ticket id (`ticket.error`) → `ticket_refused`; abort between request and ack → no ack.
11. A recipe over the host's prompt cap → `host_error`, provider never called.
12. Bad recipe id (fails the ticket id pattern) → refused before the provider is called.
13. Host name parity: the extension constant equals the host's `HOST_NAME`.

`clients/desktop/runtime-host/config.test.mjs` (new):
- Env off, and `'true'`, `'yes'`, `' 1'` → today's host: unpaired, stub, no ticket.
- Each missing or malformed value when on → refused; the entry spawned with that env exits 2.
- `createHostFromEnv` with a valid env (test `readMemory` only) builds a paired host with the **real** ollama adapter pointed at a fake loopback model HTTP server and the **real** ticket client pointed at the fake ticket server → one recipe in, exactly one ack.
- The entry spawned with a valid env on Linux: the real memory watchdog refuses an unmeasured model run (`bad_snapshot`), so no ack is recorded. That proves the entry wires the non-stub path and that it fails closed off a Mac.
- The entry spawned with no env still answers health `pairingEnabled: false, provider: 'stub'`.
- `ticket` with the stub provider → `createRuntimeHost` throws.

Build: `resolveDesktopPairing` unit test (`'1'` true; unset, `'0'`, `'true'`, `'yes'`, `' 1'` false), and the fences test checks that the unconfigured build bundle defines it as `false`.

Mutations to try (the list with the catching test goes in the commit message): drop the `enabled` check; invert `isHalted`; drop the generation check after `isHalted`; let `stop()` skip the generation bump; drop the `strip` deep-equal; accept a non-null name; drop the title check; spread input instead of rebuilding; drop `beforeFillMessage` for kill, pause, takeover or sign-out; drop the persisted-kill read; drop the signal check before ack; skip the `ticket_id` match on deliver; accept a `status` other than `recorded`; config accepting `true`; config falling back to the stub on a bad provider; drop the `stop()` disconnect; the host using `validateRecipe` instead of the metadata check; allow `ticket` with the stub; `resolveDesktopPairing` accepting a trimmed value.

Docs: update `g1-spine-verdict.md` Finding A (now wired behind the flags, with file:line citations) and record the section 2.4 open question.

## 4. As built (differences from the plan above)

- `host-metadata.mjs` has no separate title and name check. The #462 strip sets every title to `''` and every name to `null`, so "the strip changes nothing" already refuses them. A separate check could not be caught by any mutation, so it was removed.
- `guardFill(message, run)` takes no sign-out flag. `worker.mjs` sends sign-out to the fill worker as Pause, so Pause covers it.
- Taken from the plan review's optional notes: a halt-pending counter, so a Pause still being handled by the fill worker already halts a new send; a relay timeout of 40 s, above the host's 30 s; one test that pins ticket-key reuse (the same stored recipe sent twice records one ack); and the spawned valid-env test asserts that no model and no ticket request was made.
- `transport.mjs` checks an already-aborted signal before it sends.
- After the merge review (round 1): rebased on `main` at `5d669451` (#474–#478; `build.mjs` took #478's in-memory build and egress check, keeping the `__DESKTOP_PAIRING__` define and the `desktopPairing` audit field). #475's service-worker harness in `kill-stops-recording.test.mjs` now defines `__DESKTOP_PAIRING__: 'false'`. `wired-spine.test.mjs` bundles and runs the shipped `src/worker.mjs` with the flag on and off, so its routing of Kill, Pause, Take over and sign-out, and its `afterPersist` call, are tested. Two unreachable branches in `host-relay.mjs` and the unused `ticketId` parameter of `isTicketedReply` are gone.

Files outside the brief's named places, with the reason:
- `clients/extension/src/approval/worker.mjs`: read-only `halted()` accessor.
- `clients/extension/test/kill-stops-recording.test.mjs` (from #475): its worker harness defines the new build flag as off.
- `clients/extension/build-config.mjs`, `build.mjs`: the build flag, and `desktopPairing` in `dist/bundle-audit.json`.
- `clients/desktop/ticket-transport/transport.mjs`: optional abort `signal`.
- `clients/desktop/runtime-host/test-fixtures/recipe-prompt.mjs`, `host.test.mjs`: the fixture now has the stored shape (no title or name), and a test shows that a kept title or name is refused.
- `tests/unit/test_extension_client.py`: both sides of the build flag in the built bundle audit.
- `docs/cosmabot/g1-spine-verdict.md`: Finding A status and moved citations.

Checks run on this host (Linux, Dec 24, 2026, rebased on `main` at `5d669451`):
- `cd clients/extension && corepack pnpm test`, and `node --test test/*.test.mjs`: 196 tests, 195 pass, 1 skip (includes #478's `box-api-loopback.test.mjs`, which runs the real `build.mjs`) (Mac-only `raw-custody.test.mjs`).
- `cd clients/desktop/runtime-host`: lint, typecheck and build ok, and `node --test ./*.test.mjs ./providers/*.test.mjs ./native-messaging/*.test.mjs`: 107 tests, 106 pass, 1 skip (Mac-only reader).
- `cd clients/desktop/ticket-transport && node --test ./*.test.mjs`: 13 pass.
- `uv run ruff check src tests` clean; `uv run pyright src` 0 errors; `uv run pytest tests/unit/test_extension_client.py`: 2 passed.
- Mutations: 54 tried, 54 caught (table below). Each was applied alone to a clean tree, the named test file run, and the tree restored.

Mutation table (guard broken, test that caught it):

| Mutation | Caught by |
|---|---|
| worker: fill kill/pause/takeover bypass guardFill | service worker: panel Kill, Pause, Take over and sign-out end an in-flight send, no ticket |
| worker: sign-out bypasses guardFill | service worker: panel Kill, Pause, Take over and sign-out end an in-flight send, no ticket |
| worker: no afterPersist | service worker, flag on: Stop sends the stored recipe and one ticket is recorded |
| worker: pairing forced on | service worker, flag off: Stop stores the recipe and never calls connectNative |
| worker: afterPersist changes result | service worker, flag off: Stop stores the recipe and never calls connectNative |
| relay: drop enabled check | flags off: no native-messaging call and no ticket, and the persist result is untouched |
| relay: invert isHalted | flags on: one stored recipe in, action kinds to the model, exactly one ticket out |
| relay: drop generation check after isHalted | race: a stop while the halt check is still pending wins, nothing is sent |
| relay: stop() skips generation bump | race: a stop while the halt check is still pending wins, nothing is sent |
| relay: stop() does not end open sends | kill, pause |
| relay: skip recipe id check | the projection is rebuilt from allowed keys, and ids must fit both id patterns |
| relay: skip metadata check | a recipe outside the allowed set is refused by the extension and by the host, nothing sent |
| relay: accept any reply | a host reply outside the ticketed shape is a host_error |
| reply: no ticket status check | a host reply outside the ticketed shape is a host_error |
| reply: no id check | a host reply outside the ticketed shape is a host_error |
| relay: no timeout | flags on: one stored recipe in, action kinds to the model, exactly one ticket out |
| metadata: drop strip deep-equal | a recipe outside the allowed set is refused by the extension and by the host, nothing sent |
| metadata: drop schema check | a recipe outside the allowed set is refused by the extension and by the host, nothing sent |
| metadata: spread input | the projection is rebuilt from allowed keys, and ids must fit both id patterns |
| metadata: id length 128 | the projection is rebuilt from allowed keys, and ids must fit both id patterns |
| wiring: drop enabled check | flags off: no native-messaging call and no ticket, and the persist result is untouched |
| wiring: drop haltsPending | race: a stop while the halt check is still pending wins, nothing is sent |
| wiring: drop fill.halted | halted before send: kill, pause, take over, sign-out and a persisted kill send nothing |
| wiring: drop persisted kill read | halted before send: kill, pause, take over, sign-out and a persisted kill send nothing |
| wiring: guardFill no stop | kill, pause |
| wiring: kill not halting | kill, pause |
| wiring: pause not halting | race: a stop while the halt check is still pending wins, nothing is sent |
| wiring: takeover not halting | kill, pause |
| wiring: all fill messages halt | a non-halting fill message in flight leaves the send running to its ticket |
| wiring: send wrong row | flags on: one stored recipe in, action kinds to the model, exactly one ticket out |
| fill: halted ignores paused | halted before send: kill, pause, take over, sign-out and a persisted kill send nothing |
| fill: halted ignores manual | halted before send: kill, pause, take over, sign-out and a persisted kill send nothing |
| fill: halted ignores killed | halted before send: kill, pause, take over, sign-out and a persisted kill send nothing |
| build: trimmed flag accepted | build flag: only the exact string "1" turns the desktop pairing define on |
| build: truthy flag accepted | build flag: only the exact string "1" turns the desktop pairing define on |
| host: validateRecipe-only fence | a recipe outside the allowed set is refused by the extension and by the host, nothing sent |
| host: allow ticket with stub | a ticket hand-off is refused with the stub provider, which skips the recipe check |
| host: skip ticketable id check | the host refuses a request id that cannot key a ticket before the model runs |
| host: skip hand-off | flags on: one stored recipe in, action kinds to the model, exactly one ticket out |
| handoff: no abort check before ack | an unpair between ticket request and ack records nothing |
| handoff: no deliver ticket match | the host checks the deliver and the ack itself, whatever transport it is given |
| handoff: accept any status | the host checks the deliver and the ack itself, whatever transport it is given |
| handoff: accept any ack type | the host checks the deliver and the ack itself, whatever transport it is given |
| handoff: accept bad ticket option | a ticket hand-off is refused with the stub provider, which skips the recipe check |
| config: accept "true" | off unless the pairing env is exactly "1": today's unpaired stub host |
| config: stub fallback on bad provider | when on, every missing or malformed value refuses start-up |
| config: hasOwnProperty dropped | when on, every missing or malformed value refuses start-up |
| config: ticket url optional | when on, every missing or malformed value refuses start-up |
| config: ticket id unchecked | when on, every missing or malformed value refuses start-up |
| config: empty provider url ok | when on, every missing or malformed value refuses start-up |
| config: readMemory dep ignored | valid env: real ollama adapter and real ticket client, one recipe in, one ticket out |
| entry: bad config does not exit | spawned entry with a bad config exits 2 and answers nothing |
| transport: drop pre-abort check | an aborted signal stops a ticket exchange before it reaches the source; a live one does not |
| transport: signal not passed to http | an aborted signal stops a ticket exchange before it reaches the source; a live one does not |

## 5. Mac step (for the M5 runbook card; the runbook itself is not edited here)

John's Mac agent adds these steps to `docs/cosmabot/m5-gate-runbook.md`. Use only the MedGemma 2 E4B Q4 build already on the Mac; these steps do not pick a model. Invented patients only, and leave out OpenEMR pids 10, 2 and 7.

**Known blocker to check first.** The host's memory watchdog stops a model job when the model process group's RSS goes above `DEFAULT_MAX_RSS_BYTES`, which is 2 GiB ([constants.mjs:15](../../clients/desktop/runtime-host/constants.mjs#L15)). The Dec 17 run saw 9.9 GB loaded. If the model process RSS goes above 2 GiB, every wired run will end with the watchdog's `rss_limit` refusal ([watchdog.mjs:89](../../clients/desktop/runtime-host/watchdog.mjs#L89)) and no ticket; the extension shows it as `host_error`. If that happens, record the states and the sampled peak, and stop. Changing the cap is John's decision and a separate change; this card does not change it.

1. Restart the Mac. Then `sudo sysctl iogpu.wired_limit_mb=10700` (the 16 GB proxy; it resets on restart).
2. Build the extension with the spine on: `cd clients/extension && COSMABOT_EXTENSION_ENV_FILE=<the usual dev env file> COSMABOT_EXTENSION_DESKTOP_PAIRING_ENABLED=1 node build.mjs`. Check that `dist/bundle-audit.json` says `"desktopPairing": true`.
3. Start the fake ticket source on loopback and keep its port:
   `node --input-type=module -e "const m = await import('./clients/desktop/ticket-transport/fake-loopback.mjs'); const s = await m.startFakeTicketLoopbackServer(); console.log(s.baseUrl); process.on('SIGINT', () => { console.log(JSON.stringify(s.source.recorded_acks())); process.exit(0); });"`
4. Serve the E4B Q4 build on `127.0.0.1` under the name `local-runtime` (for Ollama, `ollama cp <the E4B Q4 tag on the Mac> local-runtime`; Ollama listens on `127.0.0.1:11434`).
5. Write a wrapper script, for example `~/cosmabot-runtime-host.sh`, and `chmod +x` it. Chrome starts native hosts with its own environment and a short `PATH`, so use absolute paths:
   ```sh
   #!/bin/sh
   export COSMABOT_DESKTOP_EXTENSION_PAIRING_ENABLED=1
   export COSMABOT_RUNTIME_PROVIDER=ollama
   export COSMABOT_RUNTIME_BASE_URL=http://127.0.0.1:11434
   export COSMABOT_TICKET_BASE_URL=http://127.0.0.1:<port from step 3>
   export COSMABOT_TICKET_ID=synth-ticket-openemr-lab-001
   exec <absolute path to node> <absolute path to repo>/clients/desktop/runtime-host/entry.mjs
   ```
   Check it by hand first: `printf '\x00\x00\x00\x00' | ~/cosmabot-runtime-host.sh; echo $?` must not print `refused to start` and must not exit 2.
6. Register the host for the browser in use (Chrome for Testing: `~/Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts/`; Chrome: `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`) as `com.cosmasos.desktop.runtime_host.loopback.json`, with `"path"` set to the wrapper script, `"type": "stdio"`, and `"allowed_origins": ["chrome-extension://dafmlbjpkdfjnchpcnghgkeckdbmofhf/"]` (the profile's extension id, not the test fixture's `cccc…`).
7. Record swap before the run: `sysctl vm.swapusage`. Then start sampling once a second into a file until the end: `while true; do date +%s; sysctl vm.swapusage; ollama ps; sleep 1; done > ~/wired-memory.log`.
8. Load the built extension, open the synthetic OpenEMR fixture, accept recording, do a short invented sequence (a few clicks and typing an invented value), and press Stop. Repeat 5 times; each Stop makes a new recipe and one wired call.
9. After each Stop, in the extension service worker console: `__cosmabotSpineStatus()` must be `{state: 'ok', ticketId: 'synth-ticket-openemr-lab-001'}`. Any other state is the result to record (`host_unavailable`: check the registration and the wrapper; `host_error`: the host refused or timed out. The extension does not show the host's error code, so compare the sampled model memory with the 2 GiB cap above).
10. Stop the sampling loop and the ticket source (Ctrl-C). The ticket source prints the recorded acks: one per run, each with idempotency key `rt-ack:<recipe id>`.
11. Read the per-call time from Ollama's server log (`~/.ollama/logs/server.log`, the `POST "/api/generate"` lines). The median of the 5 is the mapping time.
12. Write down the peak model memory from `ollama ps`, the swap before and after, the median, and the 5 spine states. Then remove the host manifest from step 6 and restart the Mac to clear the GPU limit.

Pass (§3.9): peak 7.5 GB or less, swap does not grow, median 3,000 ms or less, and 5 of 5 runs `ok` with 5 acks.
