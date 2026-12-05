# DSH-LLSA

[简体中文](README.md) · [Architecture](#architecture) · [Office workflows](#where-to-start-at-work) · [Install](#choose-a-channel) · [WorkBuddy showcase](https://llsa-collab-tool.app.workbuddy.host/?sharecode=3OOYNBI2HL) · [Reproduce the benchmark](#verification-and-development)

When several agents work together, LeanLink lets them hand off short findings and links to the evidence. The originals stay available for review and follow-up, and validated structured records can travel in a more compact format. LeanLink works with DeepSeek Harness and is available as a standalone Codex plugin; the [WorkBuddy adapter](workbuddy/README.md) installs in one command.

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/leanlink.en.dark.svg">
  <img src="docs/architecture/leanlink.en.light.svg" alt="DSH-LLSA architecture. SuperAgent dispatches Harness work, DSH Collab keeps evidence and references, and other hosts use the same LeanLink MCP archive.">
</picture>

In DSH, SuperAgent dispatches and reviews work while LeanLink handles compact handoffs and preserves evidence. Through Codex, WorkBuddy and other hosts, agents use the same local MCP server to archive branch results and reviews. DSH keeps its own ticket archive; the other hosts share one LeanLink archive.

[Download the interactive map](docs/architecture/leanlink.en.html?raw=true) and open it in a browser to follow handoffs or inspect a node’s source. [Run a task in Harness](#choose-a-channel) · [Install the Codex plugin](packages/codex/README.en.md#install) · [WorkBuddy showcase](https://llsa-collab-tool.app.workbuddy.host/?sharecode=3OOYNBI2HL)

## Keep the work order, send the changes

[![Sending only changes lowered estimated coordinator cost by 64.91% versus a full resend in the same thread. Every arm scored 72/72.](bench/codex-continuation/codex-continuation.en.png)](bench/codex-continuation/holdout.json)

If a source changes halfway through a job, the experimental Codex adapter can check the existing thread and send just the update. On four synthetic jobs, this cost an estimated **64.91% less** than resending the full material in the same thread. All three approaches scored **72/72**.

Estimates cover Codex coordinator calls. If all inputs miss the cache, sending only changes costs **54.99% less** than resending in the same thread and **3.65% more** than starting a new thread each round. [Per-job data](bench/codex-continuation/holdout.json) · [Figure script](bench/codex-continuation/figure.py)

## Where to start at work

[![Office workflow fit radar chart. Review and checks 92, data reconciliation 89, spreadsheets 83, research 77, presentations 68, and writing 63.](bench/codex-continuation/office-work-fit.en.png)](bench/codex-continuation/office-fit.json)

Start with reviewing documents, reconciling data, or building a spreadsheet with clear checks. For example, agents can each read a separate source and hand back discrepancies with citations. The radar chart uses editorial ratings on a **0–100 scale** for evidence reuse, verifiability, delegation, and revisions. [Scoring rubric](bench/codex-continuation/office-fit.json) · [Figure script](bench/codex-continuation/radar.py)

## Measured costs and savings

<!-- bench:start -->
**On the matched short tasks, the coordination tax fell from about 9.8× to 3.5×.** Coordination tax = total multi-agent cost ÷ cost of the matched single-agent run. The upstream multiple is a lower bound because it includes only known charges.

| Architecture | Short-task estimate (observed cache) | Coordination tax | Short-task estimate (all misses) | Long-task strict score |
| --- | ---: | ---: | ---: | ---: |
| Single agent (baseline) | $0.03715 | 1.00× | $0.03715 | 65/72 |
| Upstream SuperAgent | ≥$0.36238 | ≥9.75× | ≥$0.38297 | 8/72 |
| DSH-LLSA (file mode) | $0.13067 | 3.52× | $0.15973 | 32/72 |

Each arm scored 6/6 on the short tasks. Upstream was missing 1 usage receipt. Both USD columns apply the study's fixed rates to known usage, with cached input repriced as misses in the all-miss column. Long-task strict credit requires both a correct answer and a correct citation. See the [2026-11-26](https://github.com/TaoruiLiu19/DSH-LLSA/blob/b0a854a12f8932b66944188f6df5bc7e1dd3a6b2/README.md#长短任务实测) run summary and [comparison data](bench/comparison.json).

### Encoding · input tokens for the same content

The denominator is the same payload as plain JSON. Encoded counts include decoding instructions. An offline synthetic quality gate exposes potential savings. The last column shows the production selector without quality evidence.

<details>
<summary>Show all 16 reproducible measurements</summary>

| Fixture | Tokenizer | Codec | JSON tokens | Encoded tokens | Reduction | Without evidence |
| --- | --- | --- | ---: | ---: | ---: | --- |
| records-20 | o200k_base | table | 803 | 491 | 38.85% | json |
| records-5 | o200k_base | table | 203 | 176 | 13.30% | json |
| repeated-log | o200k_base | rle | 223 | 94 | 57.85% | json |
| mixed-log | o200k_base | json | 191 | 191 | 0.00% | json |
| nested-object | o200k_base | json | 143 | 143 | 0.00% | json |
| single-record | o200k_base | json | 41 | 41 | 0.00% | json |
| tiny-records | o200k_base | json | 18 | 18 | 0.00% | json |
| tiny-text | o200k_base | json | 3 | 3 | 0.00% | json |
| records-20 | cl100k_base | table | 823 | 478 | 41.92% | json |
| records-5 | cl100k_base | table | 208 | 178 | 14.42% | json |
| repeated-log | cl100k_base | rle | 223 | 93 | 58.30% | json |
| mixed-log | cl100k_base | json | 191 | 191 | 0.00% | json |
| nested-object | cl100k_base | json | 144 | 144 | 0.00% | json |
| single-record | cl100k_base | json | 42 | 42 | 0.00% | json |
| tiny-records | cl100k_base | json | 18 | 18 | 0.00% | json |
| tiny-text | cl100k_base | json | 3 | 3 | 0.00% | json |

</details>

### Reference handoff · wire bytes and total cost

These 6 matched long-task pairs cover LangGraph, AutoGen, and CrewAI. Each change uses the corresponding inline-handoff total as its denominator. Wire bytes measure application handoffs. Cost estimates cover all metered model calls in the group.

| Metric | Inline handoff | Reference handoff | Change |
| --- | ---: | ---: | ---: |
| Handoff bytes | 205706 | 2808 | -98.63% |
| Total model tokens | 884995 | 885589 | +0.07% |
| Total estimate (observed cache) | $0.66321 | $0.51976 | -21.63% |
| Total estimate (all misses) | $0.83888 | $0.82175 | -2.04% |

Strict score was 212/216 → 213/216. Costs are usage-based estimates. See the [run aggregates](bench/comparison.json) and [offline encoding results](bench/results.json).
<!-- bench:end -->

## Where to start

- For a single-file change or a small task with no sources to check, try one agent first. If the work itself takes the same effort and there's no evidence to reuse, extra coordination adds cost.
- If you need to compare several sources, let agents read them separately and bring back the differences with citations. Try it on a small task you know well and check the results and estimated cost.
- When making several rounds of changes to a file, check what each round produces. In the DSH long-task experiment above, strict delivery was limited. Cache hits and retries can change the total cost.

## Choose a channel

The three release channels share one version number. Install one of them; WorkBuddy uses the source adapter.

| You have | Download | Install | Requires |
| --- | ---: | --- | --- |
| No DSH yet, or you want a pinned version | about 250 MB (0.7 MB archive + dependencies) | Kit `dsh-llsa-<version>.tgz` | Node.js 24.11+, npm 11+ |
| A working DSH Web install | about 27 MB (0.4 MB archive + dependencies) | Plugin `dsh-llsa-harness-bundle-<version>.tgz` | DSH 0.2.2 line; `@deepseek-ai/*` resolvable in the profile |
| Codex only | 73 KB (23 KB archive, no dependencies) | Plugin `dsh-llsa-codex-<version>.tgz` | Node.js; no DSH |

All three archives sit under one [GitHub Releases](https://github.com/TaoruiLiu19/DSH-LLSA/releases) version next to `SHA256SUMS`. Replace `<version>` with that version; it is `0.4.2` today.

### A. Kit with its own Harness (about 250 MB)

Use this on a first install, or when you want an environment that does not drift with a host upgrade. It installs the pinned Harness from its lockfile and does not share anything with a DSH already on the machine.

```sh
tar -xzf dsh-llsa-0.4.2.tgz
cd package
npm ci
npm start
```

Building from source works too:

```sh
git clone https://github.com/TaoruiLiu19/DSH-LLSA.git
cd DSH-LLSA
npm ci
npm run build
npm start
```

1. Open the local authentication link printed in the terminal and configure the model in Harness.
2. Go to `/orchestrator/local` on the same host and submit a small, verifiable task with clear output and acceptance requirements.
3. Inspect the run at `/collab` and download accepted files from the task page. For file delivery, specify relative workspace output paths and attach source material as read-only input.

### B. Existing DSH: install as a plugin (about 27 MB, seconds)

Reuse the Harness you already run and add only the collaboration layer. If the host version does not match, fall back to the kit above.

```sh
dsh plugin --profile llsa add "<absolute path>/dsh-llsa-harness-bundle-0.4.2.tgz"
dsh --profile llsa --host "127.0.0.1" --port "3095" --no-open
```

Measured on a fresh profile: **27 MB, 8 packages, about 9 seconds**, after which both `/orchestrator/local` and `/collab` respond.

Two things that look like failures but are not:

- **Quote numeric arguments in PowerShell.** `--port 3095` reaches the `dsh.ps1` shim as an integer and fails with `error: --port must be a number, got "--no-open"`. Write `--port "3095"`; cmd is unaffected.
- **`pnpm peers check` lists six missing peers.** `@deepseek-ai/*` is supplied by the Harness host at runtime rather than installed into the profile, so the crosses do not block loading.

See the [bundle installation guide](packages/harness-bundle/README.md). The plugin declares the peer range `>=0.2.2-rc.1 <0.3.0`: prereleases of that base load, a different base refuses to start rather than run against an unverified host.

### C. Codex only: local plugin (73 KB)

No DSH needed. This archive holds an MCP server, a skill and the plugin manifest, with no npm dependencies.

```sh
tar -xzf dsh-llsa-codex-0.4.2.tgz
codex plugin marketplace add ./package
codex plugin add leanlink-codex@dsh-llsa-codex
```

DSH and Codex both keep versioned work records, concise results and references to originals under the LeanLink protocol, but each host schedules agents and owns its own state, permissions and usage. See the [LeanLink for Codex guide](packages/codex/README.en.md).

### D. WorkBuddy: one-command adapter

No DSH needed. From the repository root, run `node workbuddy/install.mjs`. It registers the local `leanlink` MCP, installs the collaboration skill and runs a smoke check. Then trust `leanlink` in the WorkBuddy connector panel. The [LLSA Collab Team](https://www.workbuddy.cn/work/launch/?sharecode=6qfb43aAb1Lm8EHJp3DVyWv83SwTAuIL-JZ1uHNDGGh7p9qmiPwNsnpyUggtnCVT&expertname=LLSA+%E5%8D%8F%E4%BD%9C%E5%9B%A2&buddy_type=workbuddy) expert package adds ready-made roles for dispatch, review and traceback. It bundles the LeanLink MCP server and a setup script: on first use it self-checks and configures the tools, and only needs one Trust click in the connector panel. See the [WorkBuddy adapter guide](workbuddy/README.md).

For a preview, open the [WorkBuddy static showcase](https://llsa-collab-tool.app.workbuddy.host/?sharecode=3OOYNBI2HL). It only presents the introduction, measurements and setup steps; it is **not a live runner**. Install locally with the script above to actually use it.

## Audit your costs

**Plan a budget.** Run the following from the source directory, or read your task from `--file task.txt`. The bounds use low and high call counts, with the task description and configurable input and output allowances per call. It makes no model requests. Include system, tool, file, and history overhead in `--extra-input-per-call`. Run `npm run estimate -- --help` for options.

```sh
npm run estimate -- "Compare the records and cite the source of each discrepancy" --output-per-call 600
```

**Export per-call receipts.** In an authenticated local Harness browser, open `/collab/api/runs/<runId>/usage.json` on the same host. Look up the run ID at `/collab/api/runs`. The export shows recorded usage, the historical price snapshot, and estimates for cache reads, uncached input, cache writes, and output. `estimated` means the estimate has all required data, `partial` means some usage is unavailable, and `unpriced` means there is no usable price snapshot. The export covers the selected run. Shared coordinator calls are recorded separately.

Replace the `prices` in the [rate example](examples/money-policy.example.json) with verified rates, point `DSH_LLSA_USAGE_PRICES` to the file, and restart. The plugin snapshots prices before each new request, independently of the optional budget limits set by `DSH_LLSA_MONEY_POLICY`. Registered loopback models default to a zero metered API rate. Account for local compute and any billed proxy upstream separately. Loopback requests with missing usage still show `partial`.

**Compare your own tasks.** Use the [custom benchmark template](bench/custom/README.md) to grade equivalent deliverables and generate a local table of cost, coordination tax, and completion.

## Packages

| Package | Role |
| --- | --- |
| [codex](packages/codex) | Codex work records and local evidence archive |
| [workbuddy](workbuddy) | WorkBuddy one-command install, skill and expert team |
| [dsh-collab](packages/dsh-collab) | LeanLink encoding, handoffs, review, and usage export |
| [harness-bundle](packages/harness-bundle) | Bundled installation for Harness Web |
| [launcher](packages/launcher) | Starts the pinned local Harness |
| [superagent](packages/superagent) | Work orders, worker execution, and file delivery |
| [web-collab](packages/web-collab) | Optional web consultation, off by default |

The real-time HUD is maintained in the separate [dsh-hud](https://github.com/TaoruiLiu19/dsh-hud) repository.

## Verification and development

```sh
npm run bench
npm run bench:check
npm run check
npm run typecheck
npm test
npm run build
```

`bench` recomputes encoding token counts and regenerates the bilingual tables. `bench:check` compares a fresh run with the committed measurements and README sections. CI runs the same check. The historical model runs use saved receipt aggregates. Collect new provider receipts by running a separate model experiment.

[MIT License](LICENSE)
