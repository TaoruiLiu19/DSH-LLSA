# 四框架修订实测 · Revision benchmark

**6 组成功配对，12 份答案全部通过逐项核算。** 原生并行每次重算两侧再汇总。LeanLink 跳过已经验收且输入未变的分审。两组使用同一题面和模型。下面只计配对修订的输入与输出 Token，实付金额和全流程成本另计。

**All 12 answers in six completed pairs matched the item-level checks.** The host ran both readers in parallel and then aggregated. LeanLink reused approved results for unchanged inputs. Each pair used the same task and model. Counts below cover input and output tokens for paired revisions only.

| 修订 · Revision | 配对 · Pairs | 原生 · Native | LeanLink | 减少 · Saved |
| --- | ---: | ---: | ---: | ---: |
| 改一侧 · One side | 3 | 7,944 | 5,971 | 24.8% |
| 改汇总 · Summary | 3 | 7,923 | 3,919 | 50.5% |
| 合计 · Total | 6 | 15,867 | 9,890 | 37.7% |

[逐次数据 · Receipts](receipts.json) · [离线复算 · Verification](verify.mjs)

```sh
node bench/codex-frameworks-20261213/verify.mjs
```

## 分批结果 · Results by batch

Windows · 2026-12-13 · Codex · gpt-6.2-sol · medium

| 版本 · Build | 框架 · Host | 修订 · Revision | 原生 Token | LeanLink Token | 原生秒 · Native s | LeanLink s |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| .17 | LangGraph 1.2.24 | 计时 · Edit | 2,619 | 1,991 | 中断 · Paused | 48.60 |
| .17 | LangGraph 1.2.24 | 超时标记 · Summary | 2,584 | 1,313 | 27.48 | 20.27 |
| .17 | Google ADK 2.15.1 | 费用 · Edit | 2,697 | 2,004 | 62.59 | 38.35 |
| .17 | Google ADK 2.15.1 | 缺口 · Summary | 2,688 | 1,286 | 40.66 | 25.30 |
| patient | CrewAI 1.15.44 | 计时 · Edit | 2,628 | 1,976 | 126.39 | 34.61 |
| patient | AutoGen AgentChat 0.7.5 | 缺口 · Summary | 2,651 | 1,320 | 52.17 | 16.11 |

- 安装版 `0.4.3-integrated.17` 的 4 套流程中，2 套完成。CrewAI 汇总和 AutoGen 左侧分审在受理后空闲超时。两份首稿失败，未自动重发。长等待源码版在这两个宿主上改用全新题目，两组都将单次空闲与总时限从 80/110 秒调至 160/210 秒。每个宿主补测两轮修订，仅一轮有原生对照。不同题目无法证明延长等待一定能挽回原请求。
- 首批完成的 4 对修订合计 10,588 → 6,594。两份托管首稿共 5,273，向两边各加一次后估算为 15,861 → 11,867，省 **25.2%**。没有单独测原生首稿。若假设宿主有可靠分支缓存，用原生回执扣掉未变化分审、保留原汇总，估算为 6,605 + 3,285 = **9,890**，恰与 LeanLink 相同。没有另跑缓存版本。
- 5 对连续计时合计 309.28 → 134.64 秒，含执行和模型等待，排除 SDK 预热。LangGraph 首次修订的测试脚本在读取成功消息时中断，沿用已完成分审后继续汇总。该对只计 Token。每对只跑一次，时间易受服务延迟影响。
- 全实验 47 次受理，45 次有计量，共 **41,489 Token**，另 2 次未知。包含首稿、非配对步骤、失败中可核实的用量。4 次重开都没有新增调用。

## Reading the evidence

- Two of four workflows completed on `0.4.3-integrated.17`. Two initial drafts stopped after acceptance, one at CrewAI aggregation and one at the AutoGen left reader. Neither request was resubmitted. A source build with longer waits used **new tasks** on these two hosts. Both arms moved from 80/110 to 160/210 seconds for idle/overall timeouts per call. Each host had two revisions and one native control. Task changes prevent causal claims about waiting longer.
- The four original pairs used 10,588 → 6,594 tokens. Charging the same 5,273 managed draft tokens to both arms gives **25.2%** estimated savings. Native drafts were unmeasured. Removing unchanged readers from native usage across both batches while keeping the observed aggregates gives a hypothetical 6,605 + 3,285 = **9,890** tokens. A host with reliable branch caching could see little additional savings.
- Five uninterrupted pairs took 309.28 → 134.64 seconds including model waits and excluding SDK warmup. The LangGraph edit paused when the test harness misread a success message. The aggregate resumed from the completed readers. Only tokens count for that pair. One sample per pair limits timing claims.
- Across drafts, revisions and partial failures, 45 of 47 accepted calls reported **41,489 known tokens**. Two had unknown usage. Four reopens added zero calls.

## 复核范围 · Audit scope

`usage` 按分审 L、R 和汇总 main 列出 `[输入, 输出]`。缺键表示没调用，`null` 表示已受理但计量未知。已知调用的缓存输入均为零。脚本从合成表格重算 A–F 的两侧结果、联合值与合计，核对每轮复用范围和计量。公开数据只保留复算所需字段，去掉会话标识、原始答复文字和本机信息。

Each `usage` entry is `[input, output]` for L, R or main. Missing keys mean no call. A null value means accepted with unknown usage. All metered calls had zero cached input. The script recomputes both sides, joint values and totals for A–F from the synthetic tables and checks which steps ran. The public extract omits session IDs, free text and local paths. It supports offline arithmetic checks without authenticating provider records or rerunning models.
