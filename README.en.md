# DSH-LLSA

[简体中文](README.md) · [Install](#choose-a-channel) · [Measurements](#measured-costs-and-savings) · [Architecture](#architecture) · [Reproduce the benchmark](#verification-and-development)

**Give each agent a clear assignment and pass on the findings and evidence it needs.** LeanLink keeps originals, input versions, and review records. The next agent can start with a short result and retrieve the evidence by reference when it needs to check a claim.

- **DeepSeek Harness** dispatches work orders, checks files, and records delivery. Use it for tasks with separate assignments and file deliverables. [Install for Harness](#choose-a-channel)
- **Codex** runs LeanLink as a standalone plugin. Delegate work, record reviews, and reopen earlier branch results in the same conversation. [Download Codex 0.4.2](https://github.com/TaoruiLiu19/DSH-LLSA/releases/download/codex-v0.4.2/dsh-llsa-codex-0.4.2.tgz) · [Run local checks](packages/codex/README.en.md#local-verification)
- **WorkBuddy** connects its collaboration skill to a local MCP server. [Setup guide](workbuddy/README.md) · [Showcase](https://llsa-collab-tool.app.workbuddy.host/?sharecode=3OOYNBI2HL)

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/leanlink.en.dark.svg">
  <img src="docs/architecture/leanlink.en.light.svg" alt="DSH-LLSA architecture. SuperAgent dispatches Harness work, DSH Collab keeps evidence and references, and other hosts use the same LeanLink MCP archive.">
</picture>

In Harness, SuperAgent dispatches and reviews work while LeanLink hands off evidence by reference. Codex and WorkBuddy can archive branch results and reviews through local MCP. Each host manages its own agent scheduling, permissions, and model usage.

[Download the interactive map](docs/architecture/leanlink.en.html?raw=true) and open it in a browser to follow handoffs or inspect a node’s source. [Run a task in Harness](#choose-a-channel) · [Install the Codex plugin](packages/codex/README.en.md#install) · [WorkBuddy showcase](https://llsa-collab-tool.app.workbuddy.host/?sharecode=3OOYNBI2HL)

## Measured costs and savings

<!-- bench:start -->
### 2026-12-06 · Building a web game from scratch

Each arm built Neon Relay from a clean workspace, added waves and touch controls, then revised focus handling and local score storage. The single agent and LLSA both delivered all three stages and scored **100/100**. In this run, LLSA cost an estimated **72.94% less** and took **6m 36s longer**.

| Single agent | Upstream SuperAgent (local adapter) | DSH-LLSA |
| --- | --- | --- |
| [![Single agent · Neon Relay](bench/readme-figures/neon-relay-single.png)](bench/readme-figures/neon-relay-single.png) | [![Upstream SuperAgent (local adapter) · Neon Relay](bench/readme-figures/neon-relay-upstream.png)](bench/readme-figures/neon-relay-upstream.png) | [![DSH-LLSA · Neon Relay](bench/readme-figures/neon-relay-llsa.png)](bench/readme-figures/neon-relay-llsa.png) |

| Architecture | Artifact score | Formal delivery | Elapsed | Observed estimate | All-miss estimate |
| --- | ---: | ---: | ---: | ---: | ---: |
| Single agent | 100/100 | 3/3 | 13m 32s | $1.31514 | $1.35624 |
| Upstream SuperAgent (local adapter) | 39/100 | 0/3 | 25m 0s (timeout) | $0.41246 | $0.43362 |
| DSH-LLSA | 100/100 | 3/3 | 20m 8s | $0.35582 | $0.41305 |

LLSA used 133,496 Sol tokens versus 602,021 for the single agent. Total tokens rose from 602,021 to 1,362,933 as more work ran on lower-priced Luna. Repricing all input as cache misses still yields a **69.54%** lower estimate for the same delivered scope.

Each arm ran once with the same 60-call, 25-minute and $2 estimate limits. The 14 offline browser checks grade the HTML saved at the end. Upstream’s 39 came from an undelivered first-stage artifact. The LLSA arm pairs the production build with workspace verification, receipt forwarding, source deduplication and a stage call reserve in the test runner. [Checks and usage data](bench/readme-game-20261206.json)

### 2026-12-06 · Fresh rerun of the original cases

The rerun uses one game-record task and one four-stage grant reconciliation task from the original study. Each condition starts with a fresh workspace and session and uses the original grader. The single-agent control uses Sol high. Upstream and LLSA retain their respective ticket workflows and run separate instances of the same Codex test gateway, configured for Sol high and Luna xhigh. Estimates use reported model usage. [LLSA source for this run, d1c028d](https://github.com/TaoruiLiu19/DSH-LLSA/tree/d1c028dd32fe7394c4e5e54233f53841c3b6a9f2)

**At the same short-task score, the LLSA estimate under the current default ticket cap was 20.22% lower than upstream SuperAgent. LLSA took 214 seconds, and upstream took 121. On the long task, LLSA formally delivered 4/4 stages and scored 32/32.**

[![Strict scores and formal deliveries in the fresh rerun](bench/readme-figures/native-rerun.en.png)](bench/readme-retest-20261206.json)

| Task | Architecture | Delivered | Correct answers | Strict score | Calls / missing | Observed estimate | All-miss estimate |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Short · game records | Single agent | 1/1 | 3/3 | 3/3 | 1 / 0 | $0.02002 | $0.02002 |
| Short · game records | Upstream SuperAgent | 1/1 | 3/3 | 3/3 | 8 / 0 | $0.17272 | $0.18819 |
| Short · game records | DSH-LLSA (historical ticket cap) | 0/1 | 0/3 | 0/3 | 8 / 0 | $0.15284 | $0.16233 |
| Short · game records | DSH-LLSA (current default) | 1/1 | 3/3 | 3/3 | 8 / 0 | $0.13779 | $0.14085 |
| Long · grant reconciliation | Single agent | 4/4 | 32/32 | 28/32 | 4 / 0 | $0.11677 | $0.11677 |
| Long · grant reconciliation | Upstream SuperAgent | 3/4 | 21/32 | 21/32 | 37 / 1 | ≥$1.10838 | ≥$1.20469 |
| Long · grant reconciliation | DSH-LLSA (historical ticket cap) | 0/4 | 0/32 | 0/32 | 8 / 0 | $0.31113 | $0.31836 |
| Long · grant reconciliation | DSH-LLSA (current default) | 4/4 | 32/32 | 32/32 | 31 / 0 | $0.79075 | $0.90219 |

The single agent had the lowest estimate on both tasks. On the long task, LLSA passed 4 additional strict checks at 6.77 times the single-agent estimate.

On the same grant task, historical LLSA scored 24/32 and the current-default rerun scored 32/32. Both LLSA tasks under the historical cap reached the token limit during the first stage. The short-task draft passed 3/3 checks before delivery stalled. The runs differ in budget and execution.

Strict credit requires both the answer and its citation. Unsent stages earn zero credit. Each case and condition was run once. Estimates include metered failed calls. The ≥ sign marks a lower bound when receipts are missing. The matched LLSA arm keeps the historical 300,000-token ticket cap. The sensitivity uses the current 20,000,000-token default. Both have the same 42-call, 25-minute and $2 estimate limits.

[Rerun data, stage grades, and measured usage](bench/readme-retest-20261206.json)

### Historical benchmark · estimated fees and formal delivery

[![Estimated cost for the two matched full-score short tasks](bench/readme-figures/native-short.en.png)](bench/comparison.json)

| Architecture | Strict short-task score | Observed estimate | Coordination tax | All-miss estimate |
| --- | ---: | ---: | ---: | ---: |
| Single agent | 6/6 | $0.03715 | 1.00× | $0.03715 |
| Upstream SuperAgent | 6/6 | ≥$0.36238 | ≥9.75× | ≥$0.38297 |
| DSH-LLSA | 6/6 | $0.13067 | 3.52× | $0.15973 |

Coordination tax divides an arm’s estimate by the matched single-agent estimate. Upstream short tasks are missing one receipt. The all-miss column reprices cached input for the same calls.

[![Strict scores and formal delivery across the two long tasks](bench/readme-figures/native-long.en.png)](bench/comparison.json)

| Architecture | Long-task formal delivery | Long-task strict score |
| --- | ---: | ---: |
| Single agent | 9/9 | 65/72 |
| Upstream SuperAgent | 1/9 | 8/72 |
| DSH-LLSA | 4/9 | 32/72 |

Five LLSA stages were never formally delivered in that run. All 32 checks on delivered stages passed. The [2026-11-26 records](https://github.com/TaoruiLiu19/DSH-LLSA/blob/b0a854a12f8932b66944188f6df5bc7e1dd3a6b2/README.md#长短任务实测) used build a93207a.

### Framework integrations · matched before and after

[![Estimated cost changes for two long-task pairs per framework](bench/readme-figures/external-cost.en.png)](bench/comparison.json)

The historical comparison covers 6 matched long-task pairs in LangGraph, AutoGen, and CrewAI. Handoff bytes measure application traffic. Tokens and estimates cover all model calls. The two pricing views show the contribution of cache discounts.

| Metric | Inline handoff | Reference handoff | Change |
| --- | ---: | ---: | ---: |
| Handoff bytes | 205,706 | 2,808 | -98.63% |
| Total model tokens | 884,995 | 885,589 | +0.07% |
| Total estimate (observed cache) | $0.66321 | $0.51976 | -21.63% |
| Total estimate (all misses) | $0.83888 | $0.82175 | -2.04% |

Strict scores were 212/216 → 213/216, and individual costs sometimes rose. Each percentage uses its corresponding inline baseline. [Per-framework data](bench/comparison.json)

[DSH figure source](bench/readme-native-figures.py) · [Integration figure source](bench/readme-external-figure.py)

<details>
<summary>Offline encoding · input tokens for the same content</summary>

The denominator is the same payload as ordinary JSON. Counts include decoding instructions. A synthetic quality gate measures encoding potential. The last column shows the production selector without quality evidence.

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

[Offline encoding data](bench/results.json)

</details>
<!-- bench:end -->

## Keep the work order, send the changes

[![Sending only changes lowered estimated coordinator cost by 64.91% versus a full resend in the same thread. Every arm scored 72/72.](bench/codex-continuation/codex-continuation.en.png)](bench/codex-continuation/holdout.json)

When a source changes, the Codex continuation adapter can verify the work order and its existing thread, then send the update. On four synthetic jobs, sending changes cost an estimated **64.91% less** than resending all material in the same thread. The fresh-thread, full-resend, and changes-only arms each scored **72/72**.

Estimates cover Codex coordinator calls. If all inputs miss the cache, sending only changes costs **54.99% less** than resending in the same thread and **3.65% more** than starting a new thread each round. [Per-job data](bench/codex-continuation/holdout.json) · [Figure script](bench/codex-continuation/figure.py)

## Where to start at work

[![Office workflow fit radar chart. Review and checks 92, data reconciliation 89, spreadsheets 83, research 77, presentations 68, and writing 63.](bench/codex-continuation/office-work-fit.en.png)](bench/codex-continuation/office-fit.json)

Start with reviewing documents, reconciling data, or building a spreadsheet with clear checks. For example, agents can each read a separate source and hand back discrepancies with citations. The radar chart uses editorial ratings on a **0–100 scale** for evidence reuse, verifiability, delegation, and revisions. [Scoring rubric](bench/codex-continuation/office-fit.json) · [Figure script](bench/codex-continuation/radar.py)

## Where to start

- For a single-file change or a small task with no sources to check, try one agent first. If the work itself takes the same effort and there's no evidence to reuse, extra coordination adds cost.
- If you need to compare several sources, let agents read them separately and bring back the differences with citations. Try it on a small task you know well and check the results and estimated cost.
- When revising a file over multiple rounds, check the file, score, and delivery receipt for each round. Cache hits, retries, and coordination calls all affect total cost.

## Choose a channel

| Environment | Download | Requires |
| --- | --- | --- |
| New or pinned Harness install | [Full kit](https://github.com/TaoruiLiu19/DSH-LLSA/releases/download/v0.4.2/dsh-llsa-0.4.2.tgz) | Node.js 24.11+, npm 11+ |
| Existing Harness Web install | [Harness plugin bundle](https://github.com/TaoruiLiu19/DSH-LLSA/releases/download/v0.4.2/dsh-llsa-harness-bundle-0.4.2.tgz) | Harness 0.2.2 line with `@deepseek-ai/*` supplied by the host |
| Codex | [Standalone Codex plugin](https://github.com/TaoruiLiu19/DSH-LLSA/releases/download/codex-v0.4.2/dsh-llsa-codex-0.4.2.tgz) | Node.js 24.11+ and a Codex client that supports local plugins |
| WorkBuddy | [Source adapter](workbuddy/README.md) | WorkBuddy with local MCP support |

Harness `v0.4.2` ships with [SHA256SUMS](https://github.com/TaoruiLiu19/DSH-LLSA/releases/download/v0.4.2/SHA256SUMS). The [standalone Codex release](https://github.com/TaoruiLiu19/DSH-LLSA/releases/tag/codex-v0.4.2) has its own tag. To use the [work-order delivery and revision changes from PR #2](https://github.com/TaoruiLiu19/DSH-LLSA/pull/2) in Harness, build from `main` as shown below.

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

Use your Harness CLI to create a dedicated profile and install the collaboration plugin. Pick a different profile name if you already have one called `llsa`.

```sh
dsh --profile llsa --from-default-profile web --dump-config
dsh plugin --profile llsa add "<absolute path>/dsh-llsa-harness-bundle-0.4.2.tgz"
dsh --profile llsa --host "127.0.0.1" --port "3095" --no-open
```

Measured on a fresh profile: **27 MB, 8 packages, about 9 seconds**, after which both `/orchestrator/local` and `/collab` respond.

Two things that look like failures but are not:

- **Quote numeric arguments in PowerShell.** `--port 3095` reaches the `dsh.ps1` shim as an integer and fails with `error: --port must be a number, got "--no-open"`. Write `--port "3095"`; cmd is unaffected.
- **`pnpm peers check` lists six missing peers.** `@deepseek-ai/*` is supplied by the Harness host at runtime rather than installed into the profile, so the crosses do not block loading.

See the [bundle installation guide](packages/harness-bundle/README.md). The plugin declares the peer range `>=0.2.2-rc.1 <0.3.0`: prereleases of that base load, a different base refuses to start rather than run against an unverified host.

### C. Codex only: local plugin (73 KB)

The archive contains a local stdio MCP server, a skill, the continuation adapter, and the plugin manifest. Extract it into a directory you plan to keep, then register the local marketplace.

```sh
tar -xzf dsh-llsa-codex-0.4.2.tgz
codex plugin marketplace add ./package
codex plugin add leanlink-codex@dsh-llsa-codex
codex plugin list --marketplace dsh-llsa-codex --json
```

When `installed` and `enabled` both show `true`, start a new Codex conversation and choose `leanlink-codex:leanlink` from the `$` skill menu. The archive defaults to `~/.leanlink-codex/`. See the [LeanLink for Codex guide](packages/codex/README.en.md#local-verification) for installation from source and tests that require no model calls.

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
