# December 2026 experiments

[Project overview](../README.en.md) · [中文](experiments.zh.md)

Versions, prices and budgets are specific to each study. Compare delivery and scores within each task before comparing usage or estimates.

<!-- bench:start -->
## 2026-12-06 · Building a web game from scratch

Each arm built Neon Relay from a clean workspace, added waves and touch controls, then revised focus handling and local score storage. The single agent and LLSA both delivered all three stages and scored **100/100**. In this run, LLSA cost an estimated **72.94% less** and took **6m 36s longer**.

[![Web game scores, formal deliveries, elapsed time, and estimated cost](readme-figures/current-game.en.png)](readme-figures/current-game.en.pdf)

| Architecture | Artifact score | Formal delivery | Elapsed | Observed estimate | All-miss estimate |
| --- | ---: | ---: | ---: | ---: | ---: |
| Single agent | 100/100 | 3/3 | 13m 32s | $1.31514 | $1.35624 |
| Upstream SuperAgent (local adapter) | 39/100 | 0/3 | 25m 0s (timeout) | $0.41246 | $0.43362 |
| DSH-LLSA | 100/100 | 3/3 | 20m 8s | $0.35582 | $0.41305 |

LLSA used 133,496 Sol tokens versus 602,021 for the single agent. Total tokens rose from 602,021 to 1,362,933 as more work ran on lower-priced Luna. Repricing all input as cache misses still yields a **69.54%** lower estimate for the same delivered scope.

Each arm ran once with the same 60-call, 25-minute and $2 estimate limits. The 14 offline browser checks grade the HTML saved at the end. Upstream’s 39 came from an undelivered first-stage artifact. The LLSA arm pairs the production build with workspace verification, receipt forwarding, source deduplication and a stage call reserve in the test runner. [Checks and usage data](readme-game-20261206.json)

## 2026-12-06 · Fresh rerun of the original cases

The rerun uses one game-record task and one four-stage grant reconciliation task from the original study. Each condition starts with a fresh workspace and session and uses the original grader. The single-agent control uses Sol high. Upstream and LLSA retain their respective ticket workflows and run separate instances of the same Codex test gateway, configured for Sol high and Luna xhigh. Estimates use reported model usage. [LLSA source for this run, d1c028d](https://github.com/TaoruiLiu19/DSH-LLSA/tree/d1c028dd32fe7394c4e5e54233f53841c3b6a9f2)

**At the same short-task score, the LLSA estimate under the current default ticket cap was 20.22% lower than upstream SuperAgent. LLSA took 214 seconds, and upstream took 121. On the long task, LLSA formally delivered 4/4 stages and scored 32/32.**

[![Strict scores, deliveries, and estimated costs for the short and four-stage tasks](readme-figures/current-rerun.en.png)](readme-figures/current-rerun.en.pdf)

| Task | Architecture | Delivered | Correct answers | Strict score | Calls / missing | Observed estimate | All-miss estimate |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Short · game records | Single agent | 1/1 | 3/3 | 3/3 | 1 / 0 | $0.02002 | $0.02002 |
| Short · game records | Upstream SuperAgent | 1/1 | 3/3 | 3/3 | 8 / 0 | $0.17272 | $0.18819 |
| Short · game records | DSH-LLSA (current default) | 1/1 | 3/3 | 3/3 | 8 / 0 | $0.13779 | $0.14085 |
| Long · grant reconciliation | Single agent | 4/4 | 32/32 | 28/32 | 4 / 0 | $0.11677 | $0.11677 |
| Long · grant reconciliation | Upstream SuperAgent | 3/4 | 21/32 | 21/32 | 37 / 1 | ≥$1.10838 | ≥$1.20469 |
| Long · grant reconciliation | DSH-LLSA (current default) | 4/4 | 32/32 | 32/32 | 31 / 0 | $0.79075 | $0.90219 |

The single agent had the lowest estimate on both tasks. On the long task, LLSA passed 4 additional strict checks at 6.77 times the single-agent estimate.

Strict credit requires both a correct answer and its citation. Unsent stages earn zero credit. Each task ran once per arm with the same 42-call, 25-minute and $2 estimate limits. LLSA used the current 20,000,000-token ticket cap. Estimates include metered failed calls. The ≥ sign marks a lower bound.

[Rerun data, stage grades, and measured usage](readme-retest-20261206.json) · [Figure script](readme-current-figures.py)

## Framework integrations · Six revisions from the same draft

LangGraph, CrewAI, and AutoGen each ran one matched interactive web revision. Both arms started from the same accepted draft and completed 6 revisions in separate sessions. The figures cover the revisions, with estimates calculated from usage receipts.

[![Sol and Luna estimated cost and submitted bytes before and after integration](readme-figures/interop-web-revisions.en.png)](readme-figures/interop-web-revisions.en.pdf)

| Framework | Accepted revisions | Observed estimate | Submitted text bytes |
| --- | ---: | ---: | ---: |
| LangGraph 1.2.24 | 6/6 → 6/6 | $0.38305 → $0.10465 (−72.68%) | 259,612 → 108,192 (−58.33%) |
| CrewAI 1.15.44 | 6/6 → 6/6 | $0.37542 → $0.14419 (−61.59%) | 259,092 → 108,757 (−58.02%) |
| AutoGen 0.7.5 | 6/6 → 6/6 | $0.37502 → $0.10083 (−73.11%) | 259,495 → 107,783 (−58.46%) |

**The common input template explains the matching byte counts.** Luna received identical user-text hashes across the three frameworks in each round for a given handoff mode. Its submitted text fell from 93,372 to 17,961 bytes. The web audit verified 72 turns across 12 separate model threads. UTF-8 bytes cover submitted text, while provider input tokens come from usage receipts.

The shared first revision also produced 11,011 Luna input tokens in each framework. The complete input, cached-input, and output usage tuples differ across frameworks in every round.

The 6 final artifacts shared one file hash. An independent browser replay passed 8/8 checks on that HTML. This comparison measures integration within a shared coordinator-and-worker workflow.

<details>
<summary>All nine slide, code, and web revision pairs</summary>

| Task | Framework | Accepted revisions | Observed estimate | Both arms repriced as cache misses |
| --- | --- | ---: | ---: | ---: |
| Interactive web | LangGraph | 6/6 → 6/6 | $0.38305 → $0.10465 (−72.68%) | $0.73944 → $0.32896 (−55.51%) |
| Interactive web | CrewAI | 6/6 → 6/6 | $0.37542 → $0.14419 (−61.59%) | $0.73010 → $0.33117 (−54.64%) |
| Interactive web | AutoGen | 6/6 → 6/6 | $0.37502 → $0.10083 (−73.11%) | $0.73100 → $0.33050 (−54.79%) |
| Slides | LangGraph | 6/6 → 6/6 | $0.20704 → $0.09904 (−52.16%) | $0.55335 → $0.29866 (−46.03%) |
| Slides | CrewAI | 6/6 → 6/6 | $0.18918 → $0.13492 (−28.68%) | $0.54831 → $0.29758 (−45.73%) |
| Slides | AutoGen | 6/6 → 6/6 | $0.20203 → $0.09822 (−51.38%) | $0.54555 → $0.29686 (−45.58%) |
| Code repair | LangGraph | 6/6 → 6/6 | $0.21112 → $0.07275 (−65.54%) | $0.52559 → $0.25835 (−50.84%) |
| Code repair | CrewAI | 6/6 → 6/6 | $0.20264 → $0.11356 (−43.96%) | $0.52268 → $0.26270 (−49.74%) |
| Code repair | AutoGen | 6/6 → 6/6 | $0.20396 → $0.07314 (−64.14%) | $0.52075 → $0.25874 (−50.31%) |

Prices per million tokens are uncached input, cached input, and output. Sol uses $2 / $0.10 / $10 and Luna uses $0.4 / $0.04 / $2. This pricing applies to this experiment. First-draft costs are recorded separately. [Per-model data and audit](readme-interop-revisions-20261206.json) · [Figure script](readme-interop-figure.py)

</details>

### 2026-12-06 · Fresh-session rerun of the same web task

The rerun used the same accepted draft and verified 72 calls across 12 fresh model threads. The audit found 0 shared threads and 0 shared turns with the archive.

| Framework | Accepted revisions | Observed estimate | Submitted text bytes | Luna provider input tokens |
| --- | ---: | ---: | ---: | ---: |
| LangGraph | 6/6 → 6/6 | $0.37599 → $0.10026 | 258,844 → 107,979 | 118,911 → 73,365 |
| CrewAI | 6/6 → 6/6 | $0.38023 → $0.15817 | 258,777 → 107,992 | 140,462 → 77,415 |
| AutoGen | 6/6 → 6/6 | $0.38573 → $0.10255 | 259,004 → 107,928 | 140,480 → 73,468 |

All pairs completed the same scope. The pooled estimate fell from $1.14195 to $0.36098, down **68.39%**. Repricing both arms as cache misses gives **55.16%** lower cost. Submitted bytes fell **58.29%**, and provider input tokens fell **40.62%**.

[Fresh run and archived audit](readme-interop-revisions-20261206.json)

## Framework integration · Reproducing HLRTF from scratch with CrewAI

Each CrewAI 1.15.44 arm started in an empty workspace with fresh model sessions. Both used Sol high, Luna xhigh, the same host checks, and independent grading. They implemented tensor completion, denoising, snapshot spectral imaging, and a command-line interface on small CPU fixtures.

**With the same delivered scope and score, the integrated arm took 8.72% less time and cost an estimated 15.13% less with reported cache usage, or 5.47% less when all input was priced as uncached.**

![CrewAI cold-start comparison of elapsed time, estimated cost, and usage by model role](readme-figures/crewai-hlrtf.en.png)

| Handoff | Formal stages | Strict score | Elapsed | Model calls | Total tokens | Observed estimate | All-miss estimate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native | 3/3 | 100/100 | 13m 51s | 10 | 295,979 | $0.20207 | $0.38286 |
| LeanLink | 3/3 | 100/100 | 12m 38s | 12 | 341,452 | $0.17149 | $0.36190 |

Sol input fell **16.46%** and total tokens rose **15.36%**. Luna made 2 additional calls. The host routed 2 deterministic check failures back to the worker before review. Both arms made 5 Sol calls in total.

This is one matched pair. The earlier integrated arm stopped during snapshot reconstruction after delivering 1/3 stages. The revised shared gate checks consistency with the coded measurement, and the data file retains both batches.

[Per-model usage and stop record](readme-crewai-hlrtf-20261206.json) · [Figure script](readme-crewai-hlrtf-figure.py)

## Native long tasks · Slide creation and code repair

The PPT task built a five-slide editable deck from scratch and revised it twice. The code task started from the same four-file repository and applied three signed policy releases. Each task ran once per architecture. Slide scores grade the final artifact, and code scores sum independent checks across the three stages.

| Task | Architecture | Score | Formal stages | Elapsed | Calls | Observed estimate |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| PPT from scratch | Single agent | 111/114 | 3/3 | 8m 22s | 15 | $0.62518 |
| PPT from scratch | Upstream SuperAgent | 0/114 | 2/3 | 25m 0s | 40 | $0.64974 |
| PPT from scratch | DSH-LLSA | 82/114 | 0/3 | 16m 40s | 17 | $0.09036 |
| Cross-file code repair | Single agent | 30/30 | 3/3 | 4m 14s | 10 | $0.30387 |
| Cross-file code repair | Upstream SuperAgent | 30/30 | 3/3 | 19m 42s | 42 | $0.75464 |
| Cross-file code repair | DSH-LLSA | 30/30 | 3/3 | 31m 19s | 46 | $1.38611 |

The single agent delivered the highest-scoring PPT. The upstream final build produced no openable PPTX, and the LLSA arm stopped in the first stage. A diagnostic copy changed category labels only and rose from 80/85 to 85/85 with 0 model calls. In code repair, all arms delivered the same quality, and LLSA had the highest cost and longest time. Its first-stage artifact already passed 10/10 hidden checks before the same file was accepted.

[Stage checks and per-model usage](readme-long-production-20261206.json)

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

[Offline encoding data](results.json)

</details>
<!-- bench:end -->
