# LeanLink for Codex

[中文](README.md)

Use **LeanLink** to archive Codex subagent results, review decisions, and the exact evidence for earlier steps. Each branch's conclusion is stored by reference, so the original text can be read back later.

## Install

For the standalone preview archive, extract it and run the following commands from the directory containing `package`. If a marketplace with that name is already registered, check its source before changing it.

```sh
codex plugin marketplace add ./package
codex plugin add leanlink-codex@dsh-llsa-codex
```

Start a new Codex conversation, choose LeanLink and ask the main agent to check your material and save the result once. Request two independent reviewers explicitly when needed. Windows users can also open `package/LeanLink.cmd` with a signed-in Codex runtime. The menu lists local Quick text jobs separately from chat.

Press `?` for an example. Press Enter for automatic routing, paste the task and enter `/run` on a separate line to preview. Option `8` reads a quoted or unquoted absolute path to a local UTF-8 txt, md, csv, log or json file. Enter an optional one-line question. The entire file and question must fit in 24,000 UTF-8 bytes. The BOM is removed and whitespace is preserved. Commands in a file are plain text. Use `/confirm` to send, or `/serial` to authorize sequential execution when both readers are new. Any other response cancels. A matching receipt is retrieved automatically.

Option `9` tests Windows MXC isolation for Node.js and Python with built-in probes. It does not open project files or request inference. If a restricted terminal cannot create a nested sandbox, open `LeanLink.cmd` directly from the Windows desktop and check again.

Option `7` lists the last ten Quick jobs in this workspace and their known usage. Enter a number for details, leave blank to exit or enter `r1` to preview recovery for the first item. Recovery requires confirmation for new calls. Older records may lack timestamps.

### Build from source

With development dependencies installed, run `node scripts/pack-codex-candidate.mjs 0.4.3-integrated.17 --verified` to create the standalone preview. Verified builds check the Codex inputs against Git and report the commit and SHA-256. Rebuild in an independent clean checkout and compare the digests. Omit the flag for a local development build. Use a fresh version for each build.

This guide describes the current workspace source. Recent Codex retests include unreleased local changes, which may be absent from the published 0.4.2 package. To reproduce the development build, build from the source containing those changes.

Use Node.js 24.11+ and a Codex client with local plugin support. Confirm that `node` and `codex` are available in your terminal. Download the DSH-LLSA repository source, then build and register its local marketplace from the repository root.

```sh
node scripts/build-codex-marketplace.mjs
codex plugin marketplace add ./artifacts/codex-marketplace
codex plugin add leanlink-codex@dsh-llsa-codex
```

After registering the marketplace, you can also select **DSH-LLSA Codex** in the desktop plugin directory and install **LeanLink for Codex** there. To use the archive tools, open a new session and select **leanlink-codex:leanlink** from the `$` skill menu.

## Fix a small project

In large repositories, choose a small set of relative paths from the project root. The runner copies only selected files and supports a restricted set of Python and .mjs modules. The initial baseline checks public and local tests. A syntax error in a test blocks generation. The menu binds confirmation to the task, file roles and private tests. When using separate CLI actions, pass the previous receipt's `input` as `--expected-input`. Preview again after upgrading.

The menu preview and CLI `--action preview` inspect the selected material locally without starting MXC or calling a model. The first `/run` reproduces the failure in isolation. For each target of at least 1,536 UTF-8 bytes and every target in `/repair`, the model returns up to eight exact replacements per file. Other short files still use full text. Ambiguous or overlapping edits stop the run without a paid retry. The model still reads the full selected inputs. The menu shows the reconstructed candidate in full once per distinct version.

Within one open work item, an ordinary failure of the original tests may be reused once within 30 seconds before generation and once within 120 seconds of candidate preparation for the first verification. Changes to the inputs, acceptance checks or runtime invalidate the record. Passing checks, timeouts and environment errors are never reused. Up to two isolated test processes run concurrently per operation. The `/apply` step runs fresh checks on the original, the candidate and each single-file rollback for multi-file changes.

This entry requires the Windows MXC provider and fails closed on unsupported systems. Each isolated interpreter checks that a sentinel outside its test copy cannot be read or written. The profile requests no network and read-only access to minimal system paths, runtime and test copy. Start the launcher directly from the Windows desktop. Other platforms can still use text review.

For multiple targets, the verifier restores one original file at a time and reruns the tests. If they stay green or lack reliable evidence, publication is blocked. Add local regression tests using `/test` or `--action verify --acceptance regression.mjs`. The menu also accepts `public.mjs|regression.mjs` in the test field. Only the first test is sent to Codex. Up to four additional tests run locally. Rechecking an existing candidate does not require another model turn. Keep all pinned tests on subsequent runs.

In a restricted host, open [LeanLink.cmd](ui/LeanLink.cmd) and choose 4. Use an absolute project directory, relative editable paths separated by `|`, a trusted test path, optional read-only dependencies and a short task. The test must throw on failure and print `PASS` on its final line on success. Review the selected files. Enter `/run` to reproduce the issue and send the selected material to the signed-in Codex account for one generation. Inspect the candidate before `/check`. After a failure, `/repair` permits one additional paid request. After success, `/apply` retests before writing. Changes to selected inputs invalidate the result. Ordinary write errors trigger rollback, but interruption can leave partial changes.

Use only trusted code. Temporary copies, timeouts and runtime restrictions cannot replace OS isolation. There is no separate Python memory limit. Select 1–8 editable files, all requiring changes, and up to 16 read-only files. Use one language, local Node 24 .mjs with assert or buffer, or Python 3.10+ .py with limited standard libraries and in-memory SQLite. The encoded request limit is 32,768 bytes. Each test has 7.5 seconds and 32 KiB of output. Candidate files and receipts are stored locally in the archive database. The workflow has no MCP execution tool.

Run `node ui/code.mjs --help` for CLI options. Default probe only tests the environment. The baseline action executes the original test. Generate is a separate paid operation without execution. Show displays code for review. Verify, repair and apply require the exact candidate digest. Use `node ui/code.mjs --history ID` after moving a project. A different run ID may incur a new charge.

## Limit text review turns

Choose `5` for automatic routing. Enter `/run` to preview the mode and turn cap locally, then `/confirm` to authorize any new calls. Matching receipts take priority. Two distinct self-contained sections with at least five distinct content lines and 80 letters or digits each qualify for a pair if the budget permits. Size is only a heuristic. Explicit single and pair choices still take precedence. Use `node leanlink/quick.mjs --auto --preview --file task.txt` to preview. Removing `--preview` authorizes up to three calls. Set `--max-turns 1` for at most one or `0` for replay only.

Two new readers can overlap once the first turn is acknowledged. Both may incur charges. Use `--pair --serial` for early stopping on an incomplete first result. The CLI accepts `--pair --count 12` to require 12 integers and one short rationale per section. Explicit pairs also accept separate `[[a]]` and `[[b]]` heading lines. Changing count changes the work item.

For explicit text pairs in chat, `leanlink_consult` accepts an optional integer-vector `count` from 1 to 256 per branch. Invalid results get no approval reference or paid retry. Always check semantics. Use `compact:true` for evidence, refs, errors, reuse and total usage without per-reader telemetry. Replay identical arguments with `compact:false` to see the full local record. Set `serial:true` for sequential checks.

On Windows open [LeanLink.cmd](ui/LeanLink.cmd), select `1`, paste the task, and submit with `/run` on a separate line. Use `2` for two independent readers followed by a final check. From the plugin directory, run `node leanlink/quick.mjs --file task.txt` or supply UTF-8 text on stdin. The default issues at most one Codex turn. Add `--pair` for up to three. For a pair write the overall question first and use exactly two headings such as `【a】` and `【b】`, each on its own line. Each reader gets only its section, so include the question and evidence there. Only the final reviewer sees the entire task.

This path uses the local Codex ChatGPT login and GPT-6.2 Sol at medium effort. Input goes to Codex. Text, results and usage are archived locally. No project access or web search is available. The limit is 24,000 UTF-8 bytes. Oversized answers or final briefs can stop the review. Turn limits do not guarantee a price.

Identical content and mode in the same workspace reuse the original receipt, including incomplete work. The default workspace is `quick` unless pinned. Inspect the run before using a new `--run` or changing whitespace, which may trigger new charges. Check decisions for rejections. On replay `newTurns` is zero and `calls` describes the original run.

In pair mode a rejection needs a matching quote from the relevant section. An unmatched quote prevents committing the review. Disputed aggregates are withheld. A matching quote establishes provenance only. In solo mode the reviewer may legitimately reject an incorrect claim.

## Integrate an existing pair of reviewers

Add the plugin's leanlink directory to the Python import path. Use Python 3.10+ and Node.js 24.11+. The [Python adapter](leanlink/pair_flow.py) and [Node entry point](leanlink/flow.mjs) run two independent text reviews through the signed-in local Codex runtime. They do not require new framework packages. Preview is local. Only run a managed task after approval and pass a turn budget.

```python
from pair_flow import PairFlow

async def preview():
    async with PairFlow("orders-v1") as flow:
        return await flow.preview(dict(summary="Calculate the shortfall",
            shared="Sum only confirmed records",
            left="Supply in units\nconfirmed 12", right="Demand in units\nconfirmed 15"))
```

For a synchronous host or a restricted Windows environment where `asyncio.run()` hangs before the first coroutine starts, use the same protocol without an event loop. Pass a synchronous `native` callback to `SyncPairFlow.dispatch`.

```python
from pair_flow import SyncPairFlow

task = dict(summary="Compute shortage", left="Supply is 12", right="Demand is 15")
with SyncPairFlow("orders-v1") as flow:
    plan = flow.preview(task)
    print(plan["plannedTurns"])
```

For the asynchronous API use `await flow.run(task, expected=plan, max_turns=plan["plannedTurns"])` after the user approves the preview. Check `deliverable` before using `final`. Keep the workspace stable for a single permission boundary and task family. Include all rules that affect either reader in `shared`. Only the final reviewer reads `summary`. Changing shared material invalidates both readers.

**Local cost estimates.** Use `await flow.estimate(task, recurring=True, max_turns=3)` or `flow.estimate(task, {recurring:true, maxTurns:3})`. The `cost` field reports expected input plus output tokens for `solo` and `managed`, along with the route, reason and sample counts. The estimate uses local receipts, source size and verified reuse, falling back to defaults. It does not authorize spending or guarantee quality. When the host can supply a comparable one-turn native callback, opt in to cost routing with `auto_cost=True` or `autoCost: true` on dispatch. Use `require_pair=True` or `requirePair: true` to insist on independent readers. Required reviews stop if the budget cannot cover them.

**Optional structured messages.** Set `structured=True` on the Python input, `structured: true` in Node, or use `--pair --structured`. The coordinator receives the complete answer, all exceptions and supporting checks that are not already present as exact lines. The original check stays in the archive. Preview revised work again after an upgrade. Earlier readers did not have their checks reviewed. Identical jobs still replay the old receipt. The coordinator judges facts and exceptions and enforces the requested format on final delivery. Inspect `communication` for candidate byte counts. This mode excludes `count`. Schema overhead can outweigh communication savings on short tasks.

**Adaptive communication.** Set `structured` to `"auto"` in a PairFlow task. Inspect `format` in the preview or estimate. Both forecasts use the same local read snapshot. Managed turns recheck live group totals and reused sources just before submission. A current approved receipt wins over a failed one. If two approved answers differ, auto mode raises `OP_CONFLICT` without a new call. Inspect both before setting `structured` explicitly. An incomplete receipt does not trigger a retry in another format. Otherwise the planner compares estimated costs without increasing the call count to pursue savings. Ties favor plain text. Explicit vectors keep their existing contract. Cost history is isolated by vector length. Request structured output explicitly if checks must be archived. This option does not choose the number of reviewers.

**Grouped totals in Node.** Import `createRowTotals` from `leanlink/flow.mjs`. Give it normalized rows such as `[{id:'T1',group:'A',amount:1200}]` after resolving versions, units and duplicates. Update by ID with `table.apply({upsert:[...rows],remove:['T2']})`. Only the old and new groups of updated rows are touched. Use `table.branch('A total in cents',['A'])` in the same Node process to bind a branch to its current sum and row count. Reuse the task object and preview again after a change. If the selected aggregates change during a run, unsent calls stop and the old result is withheld. Calls already in progress may still be charged. A native callback receives the resolved task snapshot. For a fixed or serializable snapshot, use `table.brief()` with the same arguments and regenerate the text after changes. Omit the group list for global comparisons. Values and totals must be safe integers. Use this in-memory helper only when sums and counts suffice. Review individual transactions against their original records.

**Optional incremental review.** Use `incremental=True` in a Python task or `incremental: true` in Node when independent answers suffice for aggregation. First runs use full evidence. On revisions the reviewer gets the new goal, shared rules, every answer, and source material for new reads. For approved unchanged answers it can skip the original material while checking applicability, conflicts and totals. Small inputs stay in full review if the shorter format does not save bytes.

```python
revision = dict(task, summary="Rank stores by shortfall", incremental=True)
plan = await flow.preview(revision)
# Require the original left source to check individual supply records.
detail = dict(revision, summary="Verify supply IDs and shortfalls", requireSource="L")
detail_plan = await flow.preview(detail)
```

For command-line preview use `node leanlink/quick.mjs --pair --incremental --preview --file task.txt`. Repeat common rules in every relevant section. Add `--require-source L` to retain that section's full source. Omit both options for full review. Preview again when switching modes, as their final receipts are distinct. Inspect `aggregation.mode`, `aggregation.omitted`, `fullBytes` and `sentBytes` in the receipt. Sizes are brief bytes only. A dispute blocks delivery without a paid retry. Receipts that rely on invalidated evidence become historical.

To select automatically in an already authorized workflow, call `await flow.dispatch(task, native=original_async_job, recurring=True, native_parallel=True, max_turns=3)`. The native callback is a zero-argument coroutine that enforces its own budget. Use trusted host settings for all flags. Without recurring work, or with `verified_cache=True` or `fresh=True`, the native path runs directly. With a parallel host and a three-call budget, a two- or three-turn plan stays native. Only existing approved receipts and summary-only revisions can remove a full stage. Native calls do not seed Quick history. Use `require_archive=True` to explicitly record a first review or `max_turns=2` to cap managed revisions. An incomplete managed review never falls back to the native callback. Each instance serializes managed jobs. Keep one per concurrent worker.

For recurring work that may be archived, set `require_archive=True` on the initial review and every revision to prioritize reuse. Otherwise an empty archive can stay empty when a parallel host takes every cold job. Use `patient=True` on Python `PairFlow` or `SyncPairFlow`, `patient: true` on Node.js `createPairFlow`, or `--patient` in Quick. This removes the shorter idle cutoff and allows up to 210 seconds per managed reader and final review, including setup. An explicit lower-level timeout still takes precedence. This option does not raise the call budget, retry accepted requests, or extend the host's own deadline. Inspect the receipt before resubmitting if usage is unknown.

Optional `local_wal=True` or `CODEX_LEANLINK_LOCAL_WAL=1` requests SQLite WAL with FULL synchronization on a supported single-host local disk. This setting persists on the database. Do not use it for network shares. Stop all clients before copying the archive or use SQLite's backup API. If a lock prevents switching, the existing mode stays active.

## Resume a partial text pair or failed coordinator

After previewing a recovery in menu `6` or `7`, `/confirm` keeps the default deadlines. `/confirm patient` confirms the same plan with up to 210 seconds per call.

In menu `6`, enter a local paired review ID. Check the preview, then enter `/confirm` to request only the missing reader and a new final review. This authorizes up to two additional calls. Earlier requests may still incur charges. Quick also accepts a retained result if its original, approved source is still current and matches the indexed evidence. Chat recovery still requires a result independently produced in that run. No automatic retry occurs for a disputed, superseded or unconfirmed job, a failed final review or a pair missing both replies.

Preview with `node leanlink/quick.mjs --resume ID --preview`. Confirm with `node leanlink/quick.mjs --resume ID --ticket TICKET --max-turns N` in the same workspace. Use the preview's `plannedTurns` for N. A missing reader plus aggregation takes two calls. A replay takes zero. When both readers completed but the coordinator failed before submission, timed out or returned malformed output, a verified Quick preview can offer `kind=main`. The receipt records confirmed pre-submission failures under `mainSetup` without adding a call. Recovery takes one coordinator call with full evidence and preserves earlier known costs and unknown usage. A dispute is never eligible. A durable reservation permits one recovery per input version. Reopening a job never retries it. The journal preserves the previous receipt. Recovery counters cover new calls only.

For chat, call `leanlink_consult` with the original workspace, run, inputVersion, `resume:"preview"` and `maxNew:0`. Omit text and branches. Only with explicit authorization, use `resume:"confirm"`, the returned ticket and `maxNew:1`. The chat coordinator is metered separately. Check only pending refs. Never infer complete delivery from one branch.

Each reader defaults to a 110-second total budget and an 80-second idle limit after acceptance. Only nonempty output deltas or the first final message for that turn refresh the idle timer. If completion arrives before the answer or usage, the default path allows up to two seconds from the first completion notice to drain the remaining events. This never shortens the original wait or extends the overall budget. Explicit overrides still apply. The 230-second MCP timeout allows for serial readers and cleanup. New deadline receipts identify the affected phase in `deadlineStage`. Older records can lack this information. A compact receipt with `usage:null` is incomplete. Its `knownUsage` only counts metered requests.

## Send changes only

Pair mode reuses verified identical sections in the current workspace. Put every shared rule in each relevant section. Changing just the overall question normally needs a single new turn. A new aggregate always reviews the updated task and both answers. Mode 3 enforces a two-turn limit and stops on a cold miss. Use `--max-turns 0` for receipt lookup only, or `1` to allow one new turn. To request all-new readers supply `--no-reuse` and a new `--run`. See `reused` for source references. Older whole-job receipts still replay. Branch indexing starts with this release.

For revisions in chat, `leanlink_submit` accepts 1–12 simultaneous exact, unique, nonoverlapping `patches` with `before` and `after` instead of text at the current expectedVersion. Opt in to same-run verified reader reuse via `leanlink_consult` with `reuse:true`. Use `maxNew` from 0 to 2 to cap new readers. Main chat turns count separately.

Text-only reviewers disable nested delegation. When the local GPT-6.2 Sol tool layout is recognized, a temporary copy of that model entry omits code tools. Use `CODEX_LEANLINK_STANDARD_TOOLS=1` to retain the normal catalogue. The main Codex chat is unchanged.

## Start a review in Codex chat

For short checks select the first suggested prompt and append the workspace, run and task. It requests a single reviewer and one archive write. You can also ask in English.

> Use $leanlink-codex:leanlink for a lightweight review. Use only the main agent and archive once after verification.

For an explicitly requested pair on supplied text the skill prefers `leanlink_consult`, limited to two readers per run and input version. The main chat reviews separately and has its own cost. Tool use can require interactive approval. To disable this tool set `CODEX_LEANLINK_DISABLE_CONSULT=1` for the MCP process. For project work or native agents use ordinary chat, where Codex controls total turns. If the skill file cannot be opened, select LeanLink from the skill menu in a new conversation or use its available MCP tools.

## Try a delegated task

Send `配置团队` to choose the models and effort levels or `LeanLink 默认` to select defaults. Per-conversation persistence uses the LeanLink `PostToolUse` and `UserPromptSubmit` hooks. Check them in Codex settings. Repeat `配置团队` to change the selection or send `退出 LeanLink` to turn off collaboration for this conversation. Short serial tasks stay with the parent unless the user requests a team.

Paste this request into Codex.

> Ask two subagents to review independent modules. Record this input, each branch's concise findings and evidence reference, and the review decisions. Summarize the accepted results and include a historical reference for one branch.

Call `leanlink_lookup` with workspace alone to list up to 50 recent run IDs, versions and sequence numbers in last-write order (12 by default). Include run to inspect prior steps and decisions. Open the exact saved result with `leanlink_read`.

### Review branches together

For short new runs, verify inline results and save the entire record with one `leanlink_review_results` call. Include `newRun: { text: "exact original request", steps: ["amount", "approval"] }` and inputVersion 1. The request and all inline results together may occupy up to 1 MiB. The receipt includes inputRef and result refs. Existing run names are protected. Use an upfront submission for long work or when registration must precede delegation.

Declare the current version's unique `steps` in `leanlink_submit`. After checking the evidence, call `leanlink_review_results` with workspace, run, inputVersion, opId and a results array. Each item requires a step, an explicit accepted or rejected decision, a reason, and either new text or the latest stored result ref for that step. Each batch supports up to 12 items and 1 MiB of new text. A failed item rolls back the whole batch. Retrying the same operation returns its original receipt.

Check `coverage.pending` and `coverage.rejected` in the receipt or `leanlink_lookup`. Input revisions inherit the preceding plan and reset decisions. Use `steps: []` to clear the plan. For concurrent work pass the last verified seq or throughSeq as expectedSeq on batch review. Refresh and recheck evidence on SEQ_CONFLICT. Omitting expectedSeq retains legacy append behavior.

## Review and deliver files

Omit `selections` on `leanlink_review_bundle` to start a full review with a shared first-page budget of 12,288 bytes. Before approval, fill each `unread` gap with `leanlink_read` using the suggested start and bytes. If the next character cannot fit, retry that range alone with at least minBytes. Receipts track returned bytes across readers. They cannot prove understanding. For focused checks of independently validated large files, select ranges or sections from the start. An empty array returns status alone.

Set `CODEX_LEANLINK_WORKSPACE` to a dedicated workspace ID and `CODEX_LEANLINK_ARTIFACT_ROOT` to an absolute directory you authorize before building the local marketplace. Reserve that directory for this workflow so other writers stay clear of the declared output paths. Install the resulting local plugin using the commands above.

The parent uses `leanlink_begin_artifact_run` to save the exact task and declare relative output paths and structural checks in one transaction. The host returns the input reference after freezing the input version and destination baselines. Workers save file bodies with `leanlink_stage_artifact`. The host can check headings, lists, link counts, and JSON keys. The parent verifies semantic requirements such as whether a source supports a claim.

When the host has pinned a workspace and enabled artifact delivery, `leanlink_stage_artifact` may omit `workspace`; the host supplies the pinned value. An explicitly different workspace is still rejected. Required fields such as `run`, `inputVersion`, `step`, `opId` and `text` must still be supplied. Do not rely on this completion behavior without a pinned workspace and configured artifact root.

Include the LeanLink tool names and calling method actually exposed by the host in each assignment. Direct tools may be absent from a code-mode tool list, so check the direct tool list before concluding a tool is unavailable. If it is genuinely unavailable, the worker should report the blockage and use only an authorized fallback, preserving review and delivery checks.

Declared artifact staging currently accepts UTF-8 text up to 1 MiB per file and at most 12 files per plan. PPTX and image outputs need the workflow's file delivery path and separate verification of the finished files.

An orchestrator with a fixed output specification can call this tool before starting the model. It archives the original task directly and passes the current version, steps, and output paths to the parent.

An output may declare `repair: {limit: 1, criteria: [{id: "output-contract", description: "Matches the required format"}]}`. After initial staging, a replacement needs a current host validation failure or an explicit rejection against a declared criterion. Include the `criterion` and failure detail in that review. Exhausted revisions preserve the failed state and prior evidence. Put discretionary suggestions in the acceptance record when the output meets the contract. Replaying the same write does not consume another revision.

For a mechanically verifiable criterion, set `requiresEvidence: true` and integrate a trusted checker. Registering a failure with `archive.artifacts.recordArtifactFailure` blocks approval and publication even after prior approval. The host must retest the listed criteria on the replacement and record each pass with `archive.artifacts.recordArtifactPass({workspace, run, inputVersion, ref, criterion, sha256})`. Both methods are host-only. The flag alone does not execute tests.

Supply the current baseRef when restaging a file. This is required for approved files without a repair policy. A replacement needs fresh approval. Identical publication retries return historical receipts. For current files check live.matches and changedSteps via `leanlink_artifact_status`. Fresh delivery requests return ARTIFACT_DRIFT if files changed or disappeared, preserving external edits.

Record explicit decisions with `leanlink_review_artifacts`. Once every output is approved, `leanlink_deliver_artifacts` writes the reviewed bytes and returns paths, byte counts, and SHA-256 values. If publication encounters a conflict, it keeps a record of completed writes and reports the error. Resolve the conflict and retry with the same operation ID. Earlier snapshots remain readable by reference.

Use `leanlink_review_bundle` to inspect state and evidence in one call. Each selection can retrieve Markdown `sections` or a UTF-8 byte `range`. Use `nextStart` to continue a range. Supply an already inspected reference to identify byte-identical sections. For a localized change, pass the current reference, SHA-256 and exact replacements to `leanlink_patch_artifact`. The host preserves the previous snapshot, checks the change, and issues a new reference for review.

Each returned range carries a `readToken`. When reviewing a later version of the same step, provide the earlier `priorRef` and its `readToken` as `priorReadToken` with the range. The host omits the body only when the receipt covers the bytes actually returned and the bytes remain identical. Reuse evidence only when it remains available in the current context. If it may have been compacted or is otherwise unavailable, omit the prior receipt and retrieve the body again. Missing or mismatched receipts return the body. A reused range receives a new `readToken` for later review.

When `leanlink_read` returns a nonempty page of a staged artifact, it also returns a `readToken` covering the bytes actually returned. A later `leanlink_review_bundle` can use that reference, range and receipt. Reads of ordinary archive records and reads with artifact delivery disabled retain their original response format.

After the parent checks the required outputs, `leanlink_finalize_artifacts` records the remaining approvals and publishes in one call. The workflow assigns review to the parent. The host validates references, artifacts, and destinations. Retry a transient write failure with the same operation ID. If a destination changes after publication begins, the run stays locked until the expected version is restored at that destination.

An orchestrator using the Codex CLI or App Server can use `artifactDecisionSchema` from `continuation/artifact-decision.mjs` as the final output contract. After confirming the turn completed, pass the structured decision to `completeArtifactDecision` with the host's workspace, run, version and operation ID. Display the host's delivery receipt and preserve failure or partial states for recovery.

## Continue a work order from an orchestrator

The local continuation adapter uses the signed-in Codex CLI. It can send a new question to the verified thread of an existing work order.

```sh
node packages/codex/continuation/coordinator-session.mjs ./codex-work-orders --model gpt-6.2-sol --effort high
```

Write one JSON request per line and read one response per line. Start with `id`, `scope`, `prefix`, `suffix`, and `schema`. On a follow-up, supply the original authorized `prefix` for local verification and set `prior_key` to the request ID of the previous accepted result. Start with a new scope and request ID if the original material, response contract, or permission scope changes. The orchestrator binds scope to the current user, work order, and authorization version.

For durable continuation, newly authorized material can be supplied as `evidence_append`. Keep the original `prefix` and the latest `prior_key`. The new text is sent with the current question. The host records hashes for the material and request and checks on later turns that those inputs remain visible in the original thread. If history was compacted or falls outside the verifiable range, continuation is rejected and the full authorized material must be submitted again. Use a new work order for a new permission scope or response contract.

For the latest thread on an active connection, the host verifies visible history directly. After the coordinator restarts, it resumes the thread and checks again. Audit records contain connection, checkpoint-read, and model-turn timings.

To look up a request, reuse its ID and input and set `replay_only: true`. The adapter checks the original receipt without dispatching a model turn. SQLite receipts and audit logs are stored in the specified local state directory. Use the provider's reported `usage` when measuring costs. A value of `null` means usage is unknown.

The offline usage report groups `requests.jsonl` by model and reports per-turn input, cache, output, and estimated cost. Supply rates per million tokens and a source in a JSON file.

```json
{"gpt-6.2-sol":{"currency":"USD","source":"example rates","input":2,"cachedInput":0.1,"output":10}}
```

```sh
node packages/codex/continuation/usage-report.mjs ./codex-work-orders/requests.jsonl ./prices.json
```

Missing usage or unknown cache-write quantities produce a partial estimate. Missing rates produce an unpriced result. The estimate uses the supplied rates.
For a provider that prices long-context requests differently, configure `longInputThreshold`, `longInputMultiplier`, and `longOutputMultiplier` together. Individual requests above the threshold use those multipliers and are marked in the report.

## Permissions and local data

- LeanLink archives only the content explicitly passed to its tools. Chat content, tool arguments, and tool results stay with the original session.
- Data lives in `~/.leanlink-codex/` by default. To change it, set the same absolute `CODEX_LEANLINK_HOME` path when building the marketplace and launching Codex.
- Handle approvals in Codex. This plugin does not read hidden model reasoning and does not record usage on the host's behalf.

## Codex benchmark

We repeated the reconciliation and retention plan tasks three times each. Both versions of LLSA formally delivered **24/24** files. Strict scores changed from **202/204 to 201/204**. The estimated total changed by **−4.35%** with reported caching and **+0.85%** with all input priced as cache misses. The report shows the changes and usage for each task. [Report and charts](../../bench/codex-stability/README.md#english) · [Per-run data](../../bench/codex-stability/results.json)

We also repeated four fixed-evidence coordinator scenarios twice each. Within the same thread, sending just the current question changed estimated cost by **−64.33%** with reported caching and **−55.28%** with all input priced as cache misses. Both groups scored **144/144**. [Three-arm comparison and usage](../../bench/codex-stability/README.md#same-thread-continuation)

## Local verification

Run `node --test` in `packages/codex`. From the repository root, run `node scripts/smoke-codex-plugin.mjs` with a local Codex CLI. This isolated App Server test verifies installation, skills, simulated form submission, branch coverage, exact retrieval and file delivery without a model turn.

The visualization overlay is published separately: [@dsh-llsa/hud](https://github.com/TaoruiLiu19/dsh-hud).
