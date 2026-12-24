# G1 Finding A: the wired spine (recorder → recipe → laptop model → ticket)

Card `recorder-to-laptop-model`. Synthetic data only. Off by default.

## 1. What is on `main` today (checked 2026-12-24 at `22698376`)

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

No new native host name, permission, host permission, CSP entry or model tag. The extension manifest already has `nativeMessaging`. The runtime host name `com.cosmasos.desktop.runtime_host.loopback` already exists; registering it on a Mac is a manual step for the Mac run (section 4), not a shipped install path.

### 2.2 Extension: recipe → runtime host

Three new pure modules, so the host never imports chrome-facing code and the worker wiring is testable without Chrome or Clerk:

- `src/recipes/host-metadata.mjs`: `hostRecipeMetadata(recipe)` allows a recipe only if **all** hold: `validateRecipe` passes; `stripPhi(recipe)` deep-equals the recipe (the #462 strip changes nothing, so every `role` is on the strip's role list, every `tag` on its tag list, every `css` a bare tag path with no attribute values or indices, every `url_pattern` already scrubbed); every `screens[].title` is `''`; every `name` is `null`. Anything else is refused and nothing is sent. The output is rebuilt field by field from the schema's keys, never spread from the input. It also returns the request id: the stored recipe id, which must match both the host id pattern and the ticket id pattern, else refused.
- `src/recipes/host-relay.mjs`: `createRuntimeHostRelay({runtime, enabled, isHalted, timeoutMs})` returns `{sendRecipe(recipe, recipeId), stop()}`:
  - `enabled !== true` → `{state: 'disabled'}`; `runtime.connectNative` is never called.
  - A generation counter: `stop()` bumps it synchronously and disconnects every open port. `sendRecipe` records the generation at entry and refuses (`halted`) after every await if it changed.
  - `await isHalted()` true → `{state: 'halted'}`. After that await, the final generation check, `connectNative`, port registration and `postMessage` run with no await between them.
  - Metadata refused → `{state: 'refused'}`.
  - One port per recipe: `connectNative('com.cosmasos.desktop.runtime_host.loopback')`, one `model.infer` with `id = recipeId` and `prompt = JSON.stringify(metadata)`.
  - Reply checked strictly: same id, `ok: true`, `kind: 'model.infer'`, `result` exactly `{text: string, provider: string, ticket: {ticket_id, status: 'recorded'}}` with `ticket_id` the one asked for. Anything else (including a host `ok: false`, an unpaired host, or the host's 16,384-character prompt cap) → `{state: 'host_error'}`. Disconnect before a reply (host not installed, crash) → `{state: 'host_unavailable'}`. Timeout → disconnect, `{state: 'host_error'}`.
  - Success returns only `{state: 'ok', ticketId}`. The model text never leaves the relay. `sendRecipe` never rejects; any thrown error becomes `host_error`.
- `src/recipes/spine-wiring.mjs`: `createSpineWiring({enabled, runtime, fill, storage})` returns `{afterPersist(result, store), beforeFillMessage(message)}`:
  - `afterPersist`: when `enabled` and `result.stored`, read the row with `result.id` back from the store and call `sendRecipe` without awaiting it, with a `.catch`. When off it returns immediately and touches nothing. It never changes `result`, so `finishSession`'s return is byte-for-byte today's with the flag on or off.
  - `beforeFillMessage`: on a synthetic-fill `kill`, `pause` or `takeover`, and on `sign-out`, calls `relay.stop()` synchronously, before `fill.request` runs.
  - `isHalted` = `fill.halted()` (killed, paused or manual) or `syntheticFillKilled` in `chrome.storage.session`, so a restarted service worker stays killed.
  - "Pause" here is the fill Pause on the approval panel. A recorder pause cannot apply: a recipe exists only after Stop. A fill pause does not survive a service-worker restart; the panel then shows `available`, which matches.
- `src/approval/worker.mjs` gains a read-only `halted()` accessor. No change to fill behaviour.
- `src/worker.mjs` only constructs `createSpineWiring` with `enabled: __DESKTOP_PAIRING__` and calls its two hooks.
- `build-config.mjs` gains a pure `resolveDesktopPairing(env)`: `true` only for the exact string `'1'`. `build.mjs` defines `__DESKTOP_PAIRING__` from it.

### 2.3 Runtime host: metadata check, provider and ticket hand-off

- `host.mjs` `providerPrompt` uses the same `hostRecipeMetadata` (from `host-metadata.mjs`, as `validateRecipe` is imported today), so the host refuses exactly what the extension refuses. It still passes only action kinds to the provider. Existing test fixtures with a kept title or name (`test-fixtures/recipe-prompt.mjs`) change to the stored shape.
- New `ticket` option on `createRuntimeHost`: `{transport, ticketId}`. `createRuntimeHost` throws `bad_config` if `ticket` is set with the stub provider (the stub skips the prompt check). A request id that does not fit the ticket id pattern is refused with `bad_request` before the provider is called. After a successful `model.infer`, inside the same relay/pairing/close abort signal:
  1. stop if the signal is aborted;
  2. `transport.requestTicket({ticketId, idempotencyKey: 'rt-req:' + request.id, signal})`; anything but a schema-valid `ticket.deliver` for that ticket id → `ticket_refused`;
  3. stop if aborted (a kill between request and ack records nothing);
  4. `acknowledgeTicket({ticketId, idempotencyKey: 'rt-ack:' + request.id, deliverIdempotencyKey, signal})`; anything but `ticket.result` with `status: 'recorded'` → `ticket_refused`;
  5. reply `result: {text, provider, ticket: {ticket_id, status: 'recorded'}}`.
  The model text and the recipe never go into a ticket message. Keys come from the stored recipe id, so a restarted service worker cannot reuse one.
- `ticket-transport/transport.mjs`: `requestTicket`/`acknowledgeTicket` accept an optional `signal`, passed to `http.request`.
- New `config.mjs` with `createHostFromEnv(env, deps)`; `entry.mjs` calls it. Off unless `COSMABOT_DESKTOP_EXTENSION_PAIRING_ENABLED` is exactly `1`: then it returns exactly today's host (unpaired, stub, no ticket). When on, all are required, else the entry writes one line to stderr and exits 2 (no silent fallback): `COSMABOT_RUNTIME_PROVIDER` in `ollama|mlx`; `COSMABOT_RUNTIME_BASE_URL` (optional; the adapters' loopback check applies); `COSMABOT_TICKET_BASE_URL` (the transport's loopback check); `COSMABOT_TICKET_ID` (ticket id pattern). No env names a model tag; the adapters keep defaulting to `local-runtime` and the allow-list is unchanged. `deps.readMemory` exists only for in-process tests; the entry passes none, so the real platform memory watchdog applies.

### 2.4 What "one ticket out" means here

No product code maps a model reply to a ticket today, and the ticket schema carries only ids and the cloud's fill slots. So the hand-off is: a successful local-model reply for a recipe makes the laptop request the one configured synthetic ticket and acknowledge it, as the CB-04 tests and the eval harness do. The reply gates the ticket; it does not fill it. What a model reply should put into a ticket is an open product question, recorded in the verdict doc. Putting model output into a ticket would change the cross-language wire contract.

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

## 4. Mac step (for the M5 runbook card, not edited here)

Filled in at the end of the card. It will cover:
- Chrome starts a native host with Chrome's own environment, so the manifest `path` points at a small wrapper script that sets the env and runs `entry.mjs`.
- The manifest's `allowed_origins` is the profile's extension id, not the test fixture's `cccc…`.
- The memory sampling for the 16 GB fit check (§3.9).
