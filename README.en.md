# LeanLink Super Agent

[中文](README.md) · [Framework examples](examples/frameworks) · [Codex](packages/codex/README.en.md) · [DeepSeek Harness](packages/harness-bundle/README.md) · [WorkBuddy](workbuddy/README.md) · [Benchmarks](bench/experiments.en.md)

**LeanLink cuts redundant communication between agents.** Store evidence and approvals locally, pass changes and references, and retrieve the exact source version when needed. Keep your scheduler and [add one review step](examples/frameworks).

On the second web revision, the native workflow sent **15,527 bytes** to the worker. LeanLink sent **370 bytes**. The chart shows one worker’s inputs using the common template across three frameworks.

[![Over six web revisions the worker received 17,961 bytes with LeanLink and 93,372 with the native workflow.](docs/readme/handoffs.en.svg)](bench/readme-interop-revisions-20261206.json)

## Shorter handoffs with the same number of calls

<!-- bench:start -->
**Across nine revision pairs, both workflows passed all 612 checks. LeanLink used 45.16% fewer tokens and cut estimated cost by 59.94%.**

LangGraph, CrewAI and AutoGen each handled web, presentation and code revisions. Each pair started from the same approved draft and ran six revisions. Each workflow made 108 model calls and completed 54/54 rounds.

| Task | Checks per arm | Tokens, native → LeanLink | Change | Est. USD, native → LeanLink | Change |
| --- | ---: | ---: | ---: | ---: | ---: |
| Web page | 144/144 | 1,146,734 → 662,836 | −42.20% | $1.13349 → $0.34966 | −69.15% |
| Slide deck | 288/288 | 1,261,421 → 679,564 | −46.13% | $0.59825 → $0.33218 | −44.47% |
| Code fix | 180/180 | 1,131,077 → 598,468 | −47.09% | $0.61772 → $0.25944 | −58.00% |
| **Total** | **612/612** | **3,539,232 → 1,940,868** | **−45.16%** | **$2.34946 → $0.94128** | **−59.94%** |

Across both models, submitted text fell from 2,518,104 to 746,567 bytes (**−70.35%**). Pricing every input token as a cache miss still cut estimated cost by **50.83%**. These figures exclude the shared draft.
<!-- bench:end -->

[Usage and rates by model](bench/readme-interop-revisions-20261206.json) · [Results by framework and cache scenario](bench/experiments.en.md) · [Calculation](scripts/bench-overview.mjs)

Each combination ran once per workflow with the same Sol coordinator and Luna worker. Dollar estimates use reported usage and the study’s rates.

## Add LeanLink to an existing workflow

All five examples preview locally. Running a live review uses your signed-in Codex account.

| Framework | Integration point | Tested version |
| --- | --- | --- |
| [LangGraph](examples/frameworks/langgraph_pair.py) | StateGraph node | 1.2.24 |
| [LangChain](examples/frameworks/langchain_pair.py) | RunnableLambda step | langchain-core 1.7.7 |
| [CrewAI](examples/frameworks/crewai_pair.py) | Flow step | 1.15.44 |
| [AutoGen](examples/frameworks/autogen_pair.py) | AgentChat message handler | 0.7.5 |
| [Google ADK](examples/frameworks/adk_pair.py) | Custom agent | 2.15.1 |

**Preview without a model call.** Use Node.js 24.11+ and a separate Python 3.11–3.13 environment. Skip the first two lines if you already have this branch checked out.

```sh
git clone --branch codex/adaptive-integrated-17 --single-branch https://github.com/TaoruiLiu19/DSH-LLSA.git
cd DSH-LLSA
python -m pip install langgraph==1.2.24
python examples/frameworks/langgraph_pair.py
```

Look for `plannedTurns: 3` and `newTurns: 0`. An empty archive needs two readers and a final review. The preview sends none of these requests. [Five runnable examples](examples/frameworks) · [Python and Node.js APIs](packages/codex/README.en.md#integrate-an-existing-pair-of-reviewers)

## How many calls can branch reuse skip?

A separate study tested time and ledger tasks with two independent readers and a coordinator. In Python, set `require_archive=True` on `PairFlow.dispatch` from the first draft to reuse approved results when inputs stay the same.

| Change | Work to repeat | Full rerun → LeanLink | Tokens across three pairs |
| --- | --- | ---: | ---: |
| Both inputs or a shared rule | Both readers and final review | 3 → 3 calls | — |
| One input | One reader and final review | 3 → 2 calls | 7,944 → 5,971 (−24.8%) |
| Final formula only | Final review | 3 → 1 call | 7,923 → 3,919 (−50.5%) |
| Reopen an approved result | Read the receipt | 0 new calls | 0 across four reopens |

Three pairs of each edit type produced 12 correct answers. Together, the six pairs used **15,867 tokens natively and 9,890 with LeanLink (−37.7%)**. Two initial requests timed out after acceptance. Their usage remains unknown. Follow-up tests used longer waits and new tasks.

[Completed pairs, timeouts and follow-ups](bench/codex-frameworks-20261213) · [Anonymized receipts](bench/codex-frameworks-20261213/receipts.json)

**Already caching verified branches?** Removing unchanged readers from recorded native usage while keeping the original final reviews also gives 9,890 tokens. This estimate suggests little extra savings. No separate cached run was performed.

## Choose a host

| Environment | First step |
| --- | --- |
| [Codex plugin](packages/codex/README.en.md#build-from-source) | Delegate, review and retrieve evidence in chat. Windows users can also open `LeanLink.cmd` in the preview bundle. |
| [DeepSeek Harness](packages/harness-bundle/README.md) | Assign work at `/orchestrator/local`. Inspect records and file deliveries at `/collab`. |
| [WorkBuddy](workbuddy/README.md) | Run `node workbuddy/install.mjs` to connect local MCP storage while WorkBuddy schedules agents. |
| [Other MCP clients](packages/leanlink-mcp) | Start the local archive with `node packages/leanlink-mcp/bin/server.mjs`. |

This page covers the source branch. [Release packages](https://github.com/TaoruiLiu19/DSH-LLSA/releases) are versioned separately. Build from source to use the new APIs.

## When does it pay off?

| Scenario | Evidence | Practical choice |
| --- | --- | --- |
| [Codex follow-ups](bench/codex-stability/README.md#same-thread-continuation) | Resending the snapshot and sending only the current question both scored 144/144. Estimated coordinator cost fell from $0.98908 to $0.35282 (−64.33%). | Keep the thread when the authorized evidence stays fixed. |
| [Harness, eight files](docs/experiments/2026-12-05-三臂对照/) | Native multi-agent and LLSA both scored 100/100. Total tokens fell from 5.74M to 3.38M. Time rose from 236 to 530 seconds. | Native parallelism finished faster in this single trial. LLSA used fewer tokens. |
| [Codex file delivery](bench/codex-stability/README.md#file-delivery) | Two LLSA versions each delivered 24/24 files. Scores went from 202/204 to 201/204. Only one of five equal-score pairs cost less. | For one-off creation tasks, benchmark a single agent first. |

## Check the numbers

```sh
node bench/codex-frameworks-20261213/verify.mjs
node scripts/bench-report.mjs --check
```

Both commands read local data and use no model credits. [Custom benchmarks](bench/custom/README.md) · [Architecture](docs/architecture/leanlink.en.light.svg) · [License](LICENSE)
