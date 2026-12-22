# Synthetic screen mapping

`mapScreen` takes a Chrome document, an independent synchronous identity
reader, the expected identity and work reference, draft slot IDs, the local
recipe store, and a local model callback. The reader returns the same connected
chart element as `scope` on both reads and refuses ambiguous patient context.
Only descendants with supported generic clinical labels are eligible. The callback receives `classify`,
`map`, or `guard` and an abort signal. Browser targets stay in `targets` in
the originating document. Use only `handoff` at the synthetic producer
boundary.

`issue_page_read_work` captures the server draft and issues the work reference.
`produce_fill_ticket_from_page_read` resolves the current encounter, visit,
transcript version, and draft and builds an inert CB-08 ticket. The browser
target contract and approval flow are owned by the executor work.

The default embedder is deterministic. To exercise the local adapter, supply
`createLoopbackEmbedder({enabled: true, endpoint})` as the embedder. The local
endpoint accepts a structural JSON object by POST and returns
`{"embedding":[...]}`. The adapter leaves runtime and weight configuration
to the caller.

The `web-test-build` workflow collects `test/screen-mapping.test.mjs`. The
`backend-1` shard collects `tests/unit/test_fill_ticket_producer.py`.
