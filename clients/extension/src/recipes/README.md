# CosmaBot watch-mode recipes

A recipe is the structure of one watched task: what started it, which screens
appeared, which actions happened, and how it ended. Recipes never hold typed
values, input or select contents, or other free text a user entered.

## Four parts

1. **trigger** — what started the task (`screen`, `user_action`, or
   `show_me_once`) and the starting screen index.
2. **screens** — page identity by URL pattern (ids and query values removed),
   title, and landmark roles (with optional names after PHI strip).
3. **actions** — ordered steps. Each step has an action kind (`click`,
   `focus`, `type`, `select`, `navigate`) plus the target's role, accessible
   name, nearest-interactive-ancestor info, and a structural locator. A
   `type` step records only that typing happened and the field's role and
   label — never the content.
4. **outcome** — the end screen index, a boolean success flag, and a coarse
   signal (`saved`, `staged`, `abandoned`, or `unknown`).

## Hard rules

- The JSON Schema (`recipe.schema.json`) sets `additionalProperties: false`
  on every object. Unknown fields such as `value` are rejected.
- On-device PHI strip runs before anything is stored. Typed and input/select
  values are dropped entirely (never hashed). Page text that looks like a
  patient identifier is replaced with fixed placeholders; a static allowlist
  keeps ordinary UI labels.
- A recipe that fails schema validation after stripping is dropped, never
  stored.
- Storage is local SQLite (sql.js) only. No network, cloud sync, export
  endpoint, or server upload from the store.
- The embedder interface returns a number vector for retrieval later. Only a
  deterministic test stub ships here; no real model is selected or wired.

Synthetic data only in fixtures and tests. Watch only: no fill, no Save or
Sign.
