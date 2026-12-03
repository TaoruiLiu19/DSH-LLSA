# LeanLink for Codex

[中文](README.md)

Use **LeanLink** to archive Codex subagent results, review decisions, and the exact evidence for earlier steps. Each branch's conclusion is stored by reference, so the original text can be read back later.

## Install

Use Node.js 24.11+ and a Codex client with local plugin support. Confirm that `node` and `codex` are available in your terminal. Download the DSH-LLSA repository source, then build and register its local marketplace from the repository root.

```sh
node scripts/build-codex-marketplace.mjs
codex plugin marketplace add ./artifacts/codex-marketplace
codex plugin add leanlink-codex@dsh-llsa-codex
```

After registering the marketplace, you can also select **DSH-LLSA Codex** in the desktop plugin directory and install **LeanLink for Codex** there. To use the archive tools, open a new session and select **leanlink-codex:leanlink** from the `$` skill menu.

## Try a delegated task

Paste this request into Codex.

> Ask two subagents to review independent modules. Record this input, each branch's concise findings and evidence reference, and the review decisions. Summarize the accepted results and include a historical reference for one branch.

Find earlier steps with `leanlink_lookup` and open the exact saved result with `leanlink_read`. Later corrections create new input versions, with earlier records still available.

## Continue a work order from an orchestrator

The local continuation adapter uses the signed-in Codex CLI. It can send a new question to the verified thread of an existing work order.

```sh
node packages/codex/continuation/coordinator-session.mjs ./codex-work-orders --model gpt-6.2-sol --effort high
```

Write one JSON request per line and read one response per line. Start with `id`, `scope`, `prefix`, `suffix`, and `schema`. On a follow-up, supply the full authorized `prefix` for local verification and set `prior_key` to the request ID of the previous accepted result. Start with a new scope and request ID if the source, response contract, or permissions change. The orchestrator binds scope to the current user, work order, and authorization version.

To look up a request, reuse its ID and input and set `replay_only: true`. The adapter checks the original receipt without dispatching a model turn. SQLite receipts and audit logs are stored in the specified local state directory. Use the provider's reported `usage` when measuring costs. A value of `null` means usage is unknown.

## Permissions and local data

- LeanLink archives only the content explicitly passed to its tools. Chat content, tool arguments, and tool results stay with the original session.
- Data lives in `~/.leanlink-codex/` by default. To change it, set the same absolute `CODEX_LEANLINK_HOME` path when building the marketplace and launching Codex.
- Handle approvals in Codex. This plugin does not read hidden model reasoning and does not record usage on the host's behalf.

## Local verification

Run the offline tests with `npm --prefix packages/codex test`. With a local Codex CLI, run `node scripts/smoke-codex-plugin.mjs` to verify plugin installation, skill discovery, and the MCP archive round-trip in an isolated profile, with responses from a local fixture endpoint.

The visualization overlay is published separately: [@dsh-llsa/hud](https://github.com/TaoruiLiu19/dsh-hud).
