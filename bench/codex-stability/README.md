# Codex 版 LeanLink 复测

[English](#english)

测试批次为 2026 年 12 月 8 日，使用登录后的 Codex 运行。

## 文件交付

CSV 对账和发布保留计划各做了三轮配对。每一轮从新会话与新工作目录开始，旧版和新版都使用同题、同一份评分器、Sol high 主模型和 Luna low 子模型。每次验收同时检查正式交付回执与最终文件的 SHA-256。估费使用 Codex 回执和 [实验费率](results.json)。全未命中列按同一批调用的输入全价计算。两列都以旧版费用为分母。

| 任务 | 重复 | 严格得分 | 正式交付 | 用时（秒） | 实测缓存估费变化 | 全未命中估费变化 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| CSV 对账 | 1 | 32/32 → 32/32 | 4/4 → 4/4 | 112.3 → 101.3 | +28.55% | −17.09% |
| CSV 对账 | 2 | 32/32 → 32/32 | 4/4 → 4/4 | 158.6 → 94.8 | +2.12% | −50.36% |
| CSV 对账 | 3 | 32/32 → 32/32 | 4/4 → 4/4 | 103.9 → 105.6 | +6.65% | +50.40% |
| 发布保留计划 | 1 | 35/36 → 35/36 | 4/4 → 4/4 | 162.2 → 111.2 | −40.43% | −11.22% |
| 发布保留计划 | 2 | 36/36 → 35/36 | 4/4 → 4/4 | 119.5 → 135.6 | −17.33% | +18.66% |
| 发布保留计划 | 3 | 35/36 → 35/36 | 4/4 → 4/4 | 105.5 → 132.6 | +18.02% | +40.70% |

六对合计正式交付均为 **24/24**，严格得分 **202/204 → 201/204**。主模型输入 **857,276 → 876,943 token**，全组 token **1,389,077 → 1,364,930**。计入缓存的估费 **$0.67650 → $0.64704**，全未命中 **$2.12739 → $2.14541**。新版发布保留计划第 2 次的 README 文案未匹配一条字面规则，产物已交付且功能项通过。这对计入合计，等分图保留其余五对。

Sol 计入缓存的估费 **$0.57225 → $0.55397**。它多读了 **19,667** 个输入 token，同时多命中 **30,080** 个缓存 token。Luna 输入 **497,202 → 455,528 token**，估费 **$0.10425 → $0.09307**。

![旧版与新版 Codex LLSA 的等分配对费用变化](codex-stability.zh.png)

等分配对的计入缓存估费变化中位数为 **+6.65%**，范围 **−40.43% 到 +28.55%**。实测开销随模型用量与缓存折扣一起波动。此次重复尚未证明新版可以稳定降低完整任务的花费。

## 同线程续接

发布核验、排班更新各有三轮，理赔核验、库存核验各有六轮。四题各完整重复两次，三组共 **108** 轮完成，所有用量回执齐全。各组的首轮都提供同一份已授权的证据档案，包括预先确定的修订。评分逐轮核对金额、负责人、状态和证据引用。两组原线程分别在每个场景中途重启本地协调器，各有 **8/8** 次恢复原线程的记录。[逐轮用量、评分与证据指纹](continuation.json)

| 协调器模式 | 完成轮次 | 严格得分 | 后续正文（UTF-8 字节） | 模型输入 token | 实测缓存估费 | 全未命中估费 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 每轮新开，重发证据 | 36/36 | 144/144 | 2,115,206 | 941,606 | $1.78632 | $1.91327 |
| 原线程，每轮发送证据快照 | 36/36 | 144/144 | 1,044,480 | 1,562,584 | $0.98908 | $3.15308 |
| 原线程，只发本轮问题 | 36/36 | 144/144 | 2,912 | 691,862 | $0.35282 | $1.41001 |

![相对于原线程重发证据，原线程只发本轮问题的逐次费用变化](codex-continuation-retest.zh.png)

两种原线程策略直接相比，只发本轮问题让后续正文缩短 **99.72%**，模型总输入减少 **55.72%**。实测缓存估费下降 **64.33%**，全未命中仍下降 **55.28%**。四组六轮长题配对在两种计价口径下均下降。四组短题配对的实测估费变化为 **−65.73% 到 +59.81%**。正文流量只计后续提交，输入 token 和估费覆盖首轮和后续轮次。

此测试衡量预授权证据在续接时的复用。临时换入未授权的材料、子 Agent 执行和跨天缓存表现需要单独验证。

续接试验的题目生成、评分器和运行脚本已包含在仓库内。下列命令先核对题目指纹，再使用当前源码和已登录的 Codex 运行。运行会使用模型额度，输出目录必须是尚不存在的目录。

```sh
node bench/codex-stability/continuation-study/run.mjs . --dry-run
node bench/codex-stability/continuation-study/run.mjs . ./continuation-run --rotation 0
```

该脚本针对上面的固定证据续接实验。文件交付试验的运行器和评分器目前仍在实验工作区，仓库内的 JSON 仅包含结果与指纹。这里的美元按数据文件中的实验费率估算，不代表 Codex 订阅的逐次实际账单。

## 动态追加材料初测

使用固定源码的新会话跑了两道三轮题，每轮才提供当轮的最新材料。两组分别是原线程发送截至本轮的全部更新记录，以及原线程追加本轮更新。每组第三轮前重启协调器。两题的初始正文分别为 1,361 字节和 52,240 字节。每种模式都完成 **6/6** 轮并答对全部核验项。

| 初始正文 | 模式 | 三轮输入 token | 实测缓存估费 | 全未命中估费 | 三轮耗时 |
| --- | --- | ---: | ---: | ---: | ---: |
| 1,361 字节 | 全部更新记录 | 29,680 | $0.02752 | $0.06011 | 43.7 秒 |
| 1,361 字节 | 逐轮追加 | 26,226 | $0.02061 | $0.05320 | 48.9 秒 |
| 52,240 字节 | 全部更新记录 | 69,010 | $0.05657 | $0.13877 | 30.1 秒 |
| 52,240 字节 | 逐轮追加 | 68,486 | $0.05601 | $0.13772 | 62.0 秒 |

逐轮追加在这两对中按实测缓存分别降费 **25.10%** 和 **0.99%**，耗时分别增加 **11.88%** 和 **105.94%**。两轮后续正文总量为 **439 → 365 字节**。这是协调器阶段的两对合成任务，尚不足以判断稳定性或完整多智能体任务的效果。[逐轮数据与源码指纹](dynamic-study/results.json)

可使用已登录的 Codex 在新目录重跑。运行会使用模型额度。

```sh
node bench/codex-stability/dynamic-study/run.mjs ./dynamic-run
```

加入 `--rotation 1` 可交替任务与模式的执行顺序。运行前执行 `node bench/codex-stability/dynamic-study/run.mjs --dry-run --rotation 1`，可以查看计划，不会启动模型。结果目录保存源码指纹、计划、逐轮回执和失败记录。两种顺序各重复多次才能观察顺序和缓存波动。

## 分阶段计时与重复试验

2026 年 12 月 8 日，分别以两种执行顺序复跑短更新和每轮附带 500 条合成明细的较长更新。每批两题、两种续接方式各三轮，第三轮前重启协调器。四批请求并发运行，计时受同时运行的请求影响。活动线程校验改进前和改进后各安排 **48 轮**，两次使用不同的新线程。费用为协调器按统一参考费率计算的估费。

| 批次 | 完成并答对 | 用量完整且等分的配对 | 较长更新合计估费变化 | 说明 |
| --- | ---: | ---: | ---: | --- |
| 改进前 | 45/48 | 6/8 | $0.39439 → $0.26161（3 对） | 一轮连接失败，一轮模型超时，后续一轮因前序未完成而未通过 |
| 改进后 | 48/48 | 8/8 | $0.48162 → $0.33707（4 对） | 较长更新 4 对均下降，单对下降 **21.91%–39.29%** |

较长更新组每对后续发送正文为 **114,610 → 47,024 字节**。改进后短更新的四对中两对涨费，分别为 **+14.59%** 和 **+32.77%**。配对间的缓存命中和模型用量存在波动。

增加阶段计时后，改进前有记录且成功的历史核验中位数为 **202 毫秒**，模型回合中位数为 **8.74 秒**。改进后中位数分别为 **218 毫秒**和 **9.02 秒**。对比活动线程第二轮的八次检查，直接读取历史为 **6–9 毫秒**，此前恢复线程后检查为 **10–14 毫秒**。这确认减少了一次恢复操作，整体耗时仍受模型调用和运行环境影响。

原始配对统计分别保存在 [改进前](dynamic-study/timed-results.json) 和 [改进后](dynamic-study/active-results.json)。失败、超时和缺失用量均保留。当前记录固定了协调器和测试运行器的指纹，其他依赖文件需要通过版本管理进一步固定。两批样本不构成跨天可靠性或整条多智能体工作流的证明。

## English

Both studies used a signed-in Codex host on 2026-12-08.

### File delivery

The CSV reconciliation and release retention plan each ran three times in matched pairs. Each run started in a fresh conversation and work directory. Both versions used the same task, grader, Sol high coordinator, and Luna low workers. Formal delivery receipts were checked against the final file hashes. The estimates use Codex usage receipts and the [study rates](results.json). The all-miss calculation prices every input token as uncached. Both changes use the previous version as the denominator.

| Task | Repeat | Strict score | Formal delivery | Seconds | Observed-cache cost change | All-miss cost change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| CSV reconciliation | 1 | 32/32 → 32/32 | 4/4 → 4/4 | 112.3 → 101.3 | +28.55% | −17.09% |
| CSV reconciliation | 2 | 32/32 → 32/32 | 4/4 → 4/4 | 158.6 → 94.8 | +2.12% | −50.36% |
| CSV reconciliation | 3 | 32/32 → 32/32 | 4/4 → 4/4 | 103.9 → 105.6 | +6.65% | +50.40% |
| Release retention plan | 1 | 35/36 → 35/36 | 4/4 → 4/4 | 162.2 → 111.2 | −40.43% | −11.22% |
| Release retention plan | 2 | 36/36 → 35/36 | 4/4 → 4/4 | 119.5 → 135.6 | −17.33% | +18.66% |
| Release retention plan | 3 | 35/36 → 35/36 | 4/4 → 4/4 | 105.5 → 132.6 | +18.02% | +40.70% |

Both versions formally delivered **24/24** files. Strict scores changed from **202/204 to 201/204**. Coordinator input changed from **857,276 to 876,943 tokens**, and total tokens from **1,389,077 to 1,364,930**. Cost with reported caching was **$0.67650 → $0.64704**, and all-miss cost was **$2.12739 → $2.14541**. In retention repeat 2 the current version missed one README wording check, delivered every file, and passed the functional checks. That pair stays in the totals. The chart plots the five equal-scoring pairs.

Sol's estimated cost with reported caching went from **$0.57225 to $0.55397**. It read **19,667** more input tokens while recording **30,080** more cached tokens. Luna input went from **497,202 to 455,528 tokens** and its estimated cost from **$0.10425 to $0.09307**.

![Matched-pair cost changes for the previous and current Codex LLSA versions](codex-stability.en.png)

With reported caching, the median change among the equal-score pairs was **+6.65%**, ranging from **−40.43% to +28.55%**. Model usage and cache discounts both varied across runs. These repetitions have yet to establish consistent savings for the end-to-end workflow.

### Same-thread continuation

Release checks and shift updates ran for three rounds. Claims and inventory audits ran for six. Each of the four tasks was repeated twice across three arms. All **108** rounds completed with usage receipts. All arms started with the same authorized evidence archive, including predefined revisions. Each answer was checked for amount, owner, status, and evidence citations. Each same-thread arm verified **8/8** thread resumptions after restarting the local coordinator midway through each scenario. [Per-round receipts, scores, and source fingerprints](continuation.json)

| Coordinator mode | Completed | Strict score | Follow-up text (UTF-8 bytes) | Model input tokens | Observed-cache estimate | All-miss estimate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| New thread and resend evidence each round | 36/36 | 144/144 | 2,115,206 | 941,606 | $1.78632 | $1.91327 |
| Same thread, resend the evidence snapshot | 36/36 | 144/144 | 1,044,480 | 1,562,584 | $0.98908 | $3.15308 |
| Same thread, send only the current question | 36/36 | 144/144 | 2,912 | 691,862 | $0.35282 | $1.41001 |

![Pairwise cost change with question-only follow-ups versus resent snapshots in the same thread](codex-continuation-retest.en.png)

Across the two same-thread arms, sending just the current question reduced follow-up text by **99.72%** and model input by **55.72%**. Estimated cost fell **64.33%** with reported caching and **55.28%** at all-miss rates. All four six-round pairs cost less under both estimates. Across the four short pairs, the observed-cache change ranged from **−65.73% to +59.81%**. The byte counts cover follow-ups, while model input and costs cover every round.

This experiment measures reuse of previously authorized evidence on continuation. Newly introduced evidence, worker execution, and cache behavior across days require separate validation.

The continuation scenario generator, grader, and runner are included in the repository. Check the fixture fingerprints and then run with the current source and a signed-in Codex. A run consumes model usage and requires an output directory that does not already exist.

```sh
node bench/codex-stability/continuation-study/run.mjs . --dry-run
node bench/codex-stability/continuation-study/run.mjs . ./continuation-run --rotation 0
```

This runner covers the fixed-evidence continuation study. The file-delivery runner and grader remain in the experiment workspace. The JSON in this repository contains its results and fingerprints. Dollar amounts use the study's reference rates and do not represent an itemized Codex subscription charge.

### Initial dynamic-evidence test

Two three-round scenarios used fresh threads and a fixed source snapshot. Each round revealed its new material only at that round. One arm sent all updates seen so far in the same thread. The other appended that round's update. The coordinator restarted before round three. Initial prompts were 1,361 and 52,240 bytes. Both arms completed **6/6** rounds and passed all checks.

| Initial text | Mode | Input tokens | Observed-cache estimate | All-miss estimate | Elapsed |
| --- | --- | ---: | ---: | ---: | ---: |
| 1,361 bytes | All updates | 29,680 | $0.02752 | $0.06011 | 43.7 s |
| 1,361 bytes | Append | 26,226 | $0.02061 | $0.05320 | 48.9 s |
| 52,240 bytes | All updates | 69,010 | $0.05657 | $0.13877 | 30.1 s |
| 52,240 bytes | Append | 68,486 | $0.05601 | $0.13772 | 62.0 s |

Observed-cache estimates fell **25.10%** and **0.99%** in these pairs. Elapsed time increased **11.88%** and **105.94%**. Follow-up text went from **439 to 365 bytes**. These two synthetic pairs cover the coordinator, so they cannot establish stability or end-to-end multi-agent savings. [Per-round data and source fingerprint](dynamic-study/results.json)

Run again with a signed-in Codex and a new output directory. The run consumes model usage.

```sh
node bench/codex-stability/dynamic-study/run.mjs ./dynamic-run
```

Use `--rotation 1` to alternate the task and arm ordering. Inspect the plan without model calls with `node bench/codex-stability/dynamic-study/run.mjs --dry-run --rotation 1`. The output directory stores source fingerprints, the plan, per-turn receipts, and failures. Repeat both rotations to examine ordering and cache variability.

### Repeated runs and stage timings

On 2026-12-08, short updates and longer updates with 500 synthetic records per round were repeated in both execution orders. Each batch used two tasks, two continuation modes and three rounds, with a coordinator restart before round three. Four batches ran concurrently, which affects latency. There were **48 scheduled rounds** before and after the active-thread verification change, using independent new threads. Costs cover the coordinator and use the same reference rates.

| Batch | Completed and correct | Fully metered equal-score pairs | Longer-update cost | Notes |
| --- | ---: | ---: | ---: | --- |
| Before | 45/48 | 6/8 | $0.39439 → $0.26161 (3 pairs) | A connection failure, a model timeout and one follow-up blocked by the pending turn |
| After | 48/48 | 8/8 | $0.48162 → $0.33707 (4 pairs) | All four longer-update pairs cost less, with individual changes of **−21.91% to −39.29%** |

Each longer-update pair sent **114,610 → 47,024 follow-up bytes**. Two of the four short-update pairs after the change cost more, at **+14.59%** and **+32.77%**. Model usage and cache hits varied between pairs.

Among recorded successful phases, median checkpoint reads before the change took **202 ms**, while model turns took **8.74 s**. After the change the medians were **218 ms** and **9.02 s**. For the eight second-round checks on active threads, direct history reads took **6–9 ms**, versus **10–14 ms** when resuming first. The shorter check removes a resume call. Total latency still depends on the model and environment.

Paired details are available for the [before](dynamic-study/timed-results.json) and [after](dynamic-study/active-results.json) runs. Failures, timeouts and missing usage are retained. The records fingerprint the coordinator and runner. Other dependency files require a version-controlled snapshot. These runs do not establish cross-day reliability or whole-workflow multi-agent savings.

## Figure reproduction

Regenerate the figures from the measurements using Python with Matplotlib and paperfig, with an available Chinese font.

```sh
python bench/codex-stability/figure.py
```
