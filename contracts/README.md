# Contract fixtures

`hud-v1.schema.json`, `tool-aliases-v1.json` … `tool-aliases-v7.json` and `fixtures/`
describe the read-only HUD snapshot this repository **produces**.

The contract is owned by [dsh-hud](https://github.com/TaoruiLiu19/dsh-hud), the
project that consumes it. This directory is a **frozen copy**: it exists so the
producer side can be tested without a network install, and so a change in what
this repository emits fails against the published schema rather than against a
copy that drifted quietly.

Frozen at dsh-hud `0.5.0` (2026-12-03, split from this repository).
`hud-v1.schema.json` SHA-256: `3E6C3BA501746B600EF502EA624A3C8549FE88142525AD76238B9DA6933A2E68`.

`tool-aliases-v7.json` is the DSH producer's additive alias table for the four
`collab_review_*` tools. It keeps every earlier alias unchanged. The consuming
dsh-hud release needs the matching v7 table before it can render these tools
with their native names.

## What is checked here

- `packages/dsh-collab/test/hud-projection.test.js` validates the projected
  snapshot against `hud-v1.schema.json` and asserts that every tool id the
  projection can emit maps to an alias in the newest table, and that the table
  is a superset of each earlier version.
- `scripts/update-hud-fixtures.mjs` regenerates `fixtures/` from a recorded
  step list. Run it only when the projection itself changes.

## Changing the contract

Do not edit files here to make this repository pass. A new tool category or a
new snapshot field is a contract change: open it in dsh-hud, cut a HUD release,
then update this frozen copy together with the projection, the fixtures and the
reply tests in the same pull request. The comment in `hud-projection.js` records
the same rule as `v1` compatibility notes.
