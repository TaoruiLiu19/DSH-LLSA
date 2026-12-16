# DSH-LLSA for DeepSeek Harness

[简体中文](README.zh.md) · [Releases](https://github.com/TaoruiLiu19/DSH-LLSA/releases) · [Standalone kit](https://github.com/TaoruiLiu19/DSH-LLSA#readme)

Run local multi-agent work orders inside your existing Harness Web installation. Super-agent assigns and reviews the work. LeanLink delivers compact handoffs and keeps the original messages, evidence, and model usage available to inspect.

**Collaboration mode** chooses its path by task shape: pure-text analysis, writing, checking or summarising runs directly in the session with `collab_delegate` (no ticket, no per-branch accept turn), and sibling child results arrive in one grouped `delegate_batch_results` notification. File delivery, `artifactFiles/artifactChecks`, follow-up requirements or an explicit work-order request use `llsa_start_ticket`. `groupChildResults` is the opt-in switch for the grouped notification (enabled in `harness-bundle`, off by default in the manager).

Pure-text children default to `childReasoningEffort: off`: they stay on the same inherited `deepseek-flash` model and only lower the leaf reasoning tier, while the root coordinator keeps the user-selected effort (for example High). An empty `childReasoningEffort` in `dsh-collab` leaves the original child behaviour unchanged.

## Install in a dedicated Web profile

Use a **DeepSeek Harness CLI** in the `0.2.2` line (tested with `0.2.2-rc.1`), **Node.js 24.11+**, and **pnpm** on your PATH. The plugin accepts any `0.2.2` prerelease and refuses a different base version instead of running untested. Download the `dsh-llsa-harness-bundle-<version>.tgz` asset from [GitHub Releases](https://github.com/TaoruiLiu19/DSH-LLSA/releases).

Create the profile once. If `llsa` already exists, pick a new name for all three commands. The first command replaces a profile of the same name.

```sh
dsh --profile llsa --from-default-profile web --dump-config
dsh plugin --profile llsa add "<absolute path to dsh-llsa-harness-bundle tarball>"
dsh --profile llsa --host "127.0.0.1" --port "3095" --no-open
```

A fresh profile installs in about **9 seconds and 27 MB (8 packages)**, after which both pages respond.

- **Quote numeric arguments in PowerShell**, or the `dsh.ps1` shim forwards them as integers and fails with `--port must be a number`.
- **`pnpm peers check` listing six missing peers is expected**: `@deepseek-ai/*` comes from the host runtime, not the profile.

1. Open the authentication link from the terminal. Use the same browser and address for the rest of the steps.
2. Configure the official DeepSeek API in Harness model settings. The fresh profile uses DeepSeek Flash for work orders. Submitting work orders uses your configured model account.
3. Open `http://127.0.0.1:3095/orchestrator/local` to submit a task using material you paste there. To check that the original text is preserved, try giving the agent an ID of `"007"` and ask it to return a JSON object with the ID as a string.
4. Open `http://127.0.0.1:3095/collab` to inspect the work, source material, and model usage.

The bundle supports text replies and file delivery. Select **File delivery** on the local task page to upload UTF-8 source files or editable drafts, then use the task card to download the reviewed result. If an execution reaches its budget, the same card lets you download saved drafts or start a new assignment in the existing workspace. The Web Collab and HUD packages have separate install guides in the repository.

In desktop collaboration mode, reopen the conversation where you submitted a work order and ask to see its work orders. The coordinator lists orders submitted from that conversation after this feature was enabled and can read the reviewed receipt for the selected order. You can still look up an older order by ID. For independent text files, specify their names and structural requirements, such as section headings and length limits. A child can use the check feedback to correct its draft once before the batch reaches the coordinator.

For independent files, declare the output paths on the work order and use `collab_delegate_sections` with `outputs`, assigning one distinct path per child. The children draft in parallel up to the configured limit. The host writes the approved drafts when the batch is accepted. General workspace writers assigned through `collab_delegate` run one at a time by default.

Approve the staged batch with `collab_accept_sections` before editing the saved files. If you have already revised a file, read it with `artifact_read` and use `collab_accept_sections` with `accepted: true`, the current file hash as `workspaceSha256`, and a reason for keeping the revision. A rejected declared output can be closed out the same way: correct the file yourself and approve its new `workspaceSha256` with a reason. An unchanged file is refused, because that rejection still needs a rework. The same applies to a child that failed without submitting: write the file with `artifact_write`, then close the slot out with `workspaceSha256`. A hash alone, without a changed file, is refused.

For an active multi-file order, choose **Append requirements** on the local task page and select only the files to revise. The host can carry forward previously approved independent drafts whose recorded bytes still match, with a receipt linked to the new input version. Leaving the file list unchecked applies the follow-up to the whole order.

## LeanLink text review (DSH side)

The DSH side now includes a LeanLink-style two-branch text review workflow that calls DSH's own model runtime, not the Codex App Server. Root coordinators get `collab_review_preview`, `collab_review_confirm`, `collab_review_resume_preview` and `collab_review_status`; equivalent local HTTP endpoints are `/collab/api/reviews/preview`, `/confirm`, `/resume/preview` and `/status?workspace=&run=`.

- **Preview before paying**: `collab_review_preview` never calls a model. It returns token and cost estimates for the `solo` and `pair` routes, a recommendation, reusable branches and a ticket. `collab_review_confirm` requires that ticket and `maxTurns` equal to the previewed `plannedTurns`. Expired, consumed or stale-reuse tickets are refused. A matching reviewed input returns `cached: true` without another model call.
- **Structured, incremental and direct fields**: tasks accept `structured: true` (each branch returns validated `{answer, check, exceptions}` evidence), `incremental: true` (the main reviewer omits unchanged approved branch sources when that is smaller) and `directKeys: ["L","R"]` (pair + structured; approved reader fields are copied verbatim into the final JSON object). Any rejected branch makes `deliverable: false` and no `final` is delivered.
- **Reuse and recovery**: branches are fingerprinted by source, shared rules, structured mode and model settings. Only the latest accepted decision is reusable; a later rejection of the same bytes blocks reuse, and `reuse: false` disables the cache. `collab_review_resume_preview` issues a fresh ticket that lists only missing readers or the missing main review. Completed readers with matching fingerprints are not repeated; failed or invalid main reviews only rerun the main reviewer. `review_call_failed` events retain diagnostic status; admitted calls are never resent automatically.
- **Material compression and pressure gate**: long same-month CSV tables in a branch are encoded with a reversible year/month shorthand, and repeated cross-branch rules in the main material are removed reversibly. Receipts record `table` and `deduplication` `savedBytes`. Explicit 429/503/529 or overload signals start a cooldown window (60 s by default, concurrency reduced to one); preview/status expose `pressure.state/limit/retryAfterMs`, and confirm waits until the gate opens or returns `REVIEW_BUSY` beyond its wait limit. Quota exhaustion, login failures and business rejections do not trip this gate.
- **Cost and configuration**: estimates prefer the matching rate in `DSH_LLSA_USAGE_PRICES` (or `usagePriceFile`); when none is configured, known models such as `deepseek-official/deepseek-flash` use the same RMB peak/off-peak schedule as the local usage plugin (workdays 09:00–12:00 and 14:00–18:00 Beijing time are peak; weekends are flat off-peak from 2026-08-23; off-peak 0.05/1.5/4.5 and peak 0.1/3/9 CNY per million cacheHit/cacheMiss/output). A call is priced at its **start** instant. Only a model without a configured or scheduled price stays explicitly `unpriced`. Output forecasts prefer same-model, same-reasoning workspace history and otherwise use the global median; forecasting also discounts input by the observed cache-read share and folds historical failure and pair-rejection rates into an expected-attempts penalty (capped at 4×), exposed as `estimated.penalty`. `estimated.cost.amount` is the penalized expected cost while `rawAmount` is the unpenalized forecast. When no review model is configured explicitly it follows the current DSH default model and reasoning effort; override with `DSH_LLSA_REVIEW_PROVIDER`, `DSH_LLSA_REVIEW_MODEL`, `DSH_LLSA_REVIEW_REASONING_EFFORT`, `DSH_LLSA_REVIEW_MAX_OUTPUT_TOKENS` and `DSH_LLSA_REVIEW_MAX_RUN_TOKENS` (0 inherits the global run budget). For long tutorial text at high reasoning, use an output cap of 16384. Review calls bind to a DSH collaboration session, enter `usage_calls`/the run budget, and any started call without a recorded completion is reported as `previousUsageUnknown`; retrying it requires explicit `acceptUnknown: true`.
- **Work-order and local-task integration**: `collab_delegate_sections` (section batches and `outputs` artifacts) accepts an optional `review: {mode, structured, incremental, directKeys, reuse, acceptUnknown}` binding. For every bound item the host automatically previews without a model call, confirms the recommended route, and attaches a `review` summary (state/receiptId/deliverable/final) to the work item and delivered batch before the coordinator sees it. `collab_accept` / `collab_accept_sections` only accept `reviewed` results; rejected or failed reviews must be handed back for rework. Bindings map stably from the section/output slot to a review workspace/run; a retry that omits `review` inherits the previous binding, and after input or requirement changes unchanged accepted branches or a complete cached receipt are reused so only changed branches run. A pending review left by a crash is marked `REVIEW_INTERRUPTED` on restart and blocks acceptance. `POST /collab/api/local/tasks` (`LocalWorkspace.startTask`) also accepts `review`: the final answer is reviewed after it is saved, and the job is marked `completed` only when the review is `reviewed` (rejected/failed jobs become `needs_attention` with `REVIEW_REJECTED` / `REVIEW_FAILED`).

These tools are available to root coordinators only, not managed children. A real-model fee test on the local three-arm AI tutorial Day 1 drafts is recorded in `E:\DSH-LLSA\experiments\三端AI教程制作-费用测试-2026-12-16\README.md`; a 4096 output cap produced an empty response at high reasoning, so long tutorial text needs 16384.

## Tuning the limits

All four limits can be overridden with environment variables; restart after changing them:

| Variable | Default | Effect |
|---|---:|---|
| `DSH_LLSA_MAX_OUTPUT_TOKENS` | 16384 | Output cap per delegated child and the cost-estimate reservation (needed for long tutorial output at high reasoning; it is a cap, not a target) |
| `DSH_LLSA_MAX_RUN_TOKENS` | 20000000 | Cumulative token cap for one work order |
| `DSH_LLSA_COORDINATOR_MAX_OUTPUT_TOKENS` | 16384 | Output cap for the work-order coordinator |
| `DSH_LLSA_WORKER_MAX_OUTPUT_TOKENS` | 8192 | Output cap for a work-item session |

Four cautions:

- Setting a cap above the model's own output limit does not lengthen an answer; it makes the request fail. Raise in small steps and watch one run.
- For multi-document work, do not expect the coordinator to write everything in one reply: have each branch write its own file and let the coordinator write only the overview.
- Delegated children bill the model account you configured, bounded by DSH_LLSA_MAX_RUN_TOKENS. Set allowPaidManagedChildren back to false to turn delegation off.
- **Do not override a single key in the profile**: an `- id: llsa` entry under `~/.dsh/profiles/<name>/cordis.patch.yml` replaces the whole config instead of merging, so one key silently resets the others, including the delegation opt-in. Use the environment variables above.

## Known limitation: the work-order conversation inherits the profile's tools

The collaboration mode is an ordinary session with a preset, so the tools it sees are every tool the profile registers, including everything a mounted MCP server registers. Those definitions ride along on each request of that conversation.

Measured on a machine running the REA reverse-engineering MCP (0.4.2):

| Session | Tools | Composition |
|---|---:|---|
| Collaboration mode | 288 | 255 MCP (`mcp__rea__*`) + 9 TTS + 8 collaboration + 16 core |
| Work-order worker | 303 | 255 MCP (`mcp__rea__*`) + 48 of its own |

About 87% of those definitions come from a single MCP server. The context cost, the bill, and the run budget of a work order are therefore set by how many MCP servers that profile mounts, not by the bundle.

The plugin cannot mask them with `tools.restrict()`: it only acts on global tools and needs each name spelled out, which is unreliable in a preset scope (337 global tools were denied while the request still carried 288), so that code is gone. The switch that works is at the configuration layer — set `disabled: true` on the entry **in the layer that declares it**:

```yaml
- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      disabled: true
      config: ...
```

From the composition above, turning it off should bring this machine to 33 tools (collaboration mode) and 48 (worker).

Two ways to get it wrong:

- **Edit the layer that declares the entry.** Writing `- id: rea-mcp` + `disabled: true` into `~/.dsh/profiles/<name>/cordis.patch.yml` does nothing except log `patch: entry "rea-mcp" not found`. Any "profile layer patches a global layer entry" arrangement behaves the same way.
- **Do not judge the result by the UI.** Decompress `%USERPROFILE%\.dsh\sessions\<workspace>\session-<id>\session.v4.jsonl.zstd` and count `data.header.tools.length` on the `request/header` events; that is the list the model actually receives.

## Stop or remove

Stop Harness with **Ctrl+C**. To end the browser session, clear site data for the Harness address. To remove the bundle, stop Harness and run `dsh plugin --profile llsa remove @dsh-llsa/harness-bundle`. Its local history resides in the `dsh-llsa` directory of the profile. Keep a copy of that directory if you need the records.

[MIT license](https://github.com/TaoruiLiu19/DSH-LLSA/blob/main/LICENSE) · [Upstream notices](https://github.com/TaoruiLiu19/DSH-LLSA/blob/main/NOTICE)
