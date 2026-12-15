# LeanLink Super Agent

[English](README.en.md) · [接入现有框架](examples/frameworks) · [Codex](packages/codex/README.md) · [DeepSeek Harness](packages/harness-bundle/README.zh.md) · [WorkBuddy](workbuddy/README.md) · [实验记录](bench/experiments.zh.md)

**LeanLink 解决多智能体框架里的过度沟通。** 原文和验收记录保存在本地。后续交接优先传改动和证据引用，需要时再按版本回查。保留现有框架的调度，在复核步骤[接入 LeanLink](examples/frameworks) 即可。

同一份网页的第二轮修订，原生流程给执行 Agent 发送了 **15,527 字节**，LeanLink 只发了 **370 字节**。三个框架使用相同的交接模板，下图展示单个执行 Agent 收到的正文。

[![网页六轮修订中，单个执行 Agent 累计收到的正文从 93,372 降至 17,961 字节。](docs/readme/handoffs.zh.svg)](bench/readme-interop-revisions-20261206.json)

## 交接更短，模型调用次数相同

<!-- bench:start -->
**9 组修订对照，两边均通过 612 项检查。LeanLink 少用 45.16% 的 Token，估费降低 59.94%。**

LangGraph、CrewAI、AutoGen 分别完成网页、演示文稿和代码三类任务。每对从同一份已验收首稿开始，连续修改 6 轮。两组各调用模型 108 次，各完成 54/54 轮。

| 任务 | 两边各通过 | 总 Token，原生 → LeanLink | 减少 | 估费，原生 → LeanLink | 减少 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 互动网页 | 144/144 | 1,146,734 → 662,836 | −42.20% | $1.13349 → $0.34966 | −69.15% |
| 演示文稿 | 288/288 | 1,261,421 → 679,564 | −46.13% | $0.59825 → $0.33218 | −44.47% |
| 代码修复 | 180/180 | 1,131,077 → 598,468 | −47.09% | $0.61772 → $0.25944 | −58.00% |
| **合计** | **612/612** | **3,539,232 → 1,940,868** | **−45.16%** | **$2.34946 → $0.94128** | **−59.94%** |

两种模型合计提交正文从 2,518,104 降到 746,567 字节，减少 **70.35%**。按实验费率将全部输入改按未命中计价，估费仍低 **50.83%**。仅统计修订阶段，首稿另计。
<!-- bench:end -->

[逐模型用量与费率](bench/readme-interop-revisions-20261206.json) · [逐框架结果与全未命中估费](bench/experiments.zh.md) · [复算代码](scripts/bench-overview.mjs)

每种组合测一对，使用相同的 Sol 主模型和 Luna 子模型。费用按模型回执和实验单价估算。

## 接入已有工作流

五个示例都可在本地预览。实际执行使用已登录的 Codex 账号。

| 框架 | 接入位置 | 已验证版本 |
| --- | --- | --- |
| [LangGraph](examples/frameworks/langgraph_pair.py) | StateGraph 节点 | 1.2.24 |
| [LangChain](examples/frameworks/langchain_pair.py) | RunnableLambda 步骤 | langchain-core 1.7.7 |
| [CrewAI](examples/frameworks/crewai_pair.py) | Flow 步骤 | 1.15.44 |
| [AutoGen](examples/frameworks/autogen_pair.py) | AgentChat 消息处理 | 0.7.5 |
| [Google ADK](examples/frameworks/adk_pair.py) | 自定义 Agent | 2.15.1 |

**零模型调用预览**　使用 Node.js 24.11+ 和独立的 Python 3.11–3.13 环境。已在本分支根目录时，跳过前两行。

```sh
git clone --branch codex/adaptive-integrated-17 --single-branch https://github.com/TaoruiLiu19/DSH-LLSA.git
cd DSH-LLSA
python -m pip install langgraph==1.2.24
python examples/frameworks/langgraph_pair.py
```

示例会显示 `plannedTurns: 3` 和 `newTurns: 0`。空库预计需要两次分审和一次汇总，预览没有调用模型。[五个可运行示例](examples/frameworks) · [Python 与 Node.js 接口](packages/codex/README.md#接入已有双人复核流程)

## 复用已验收分支，少调几次模型？

另一组实验用计时和账务题测试分支复用。每题由两个 Agent 独立核算，主 Agent 汇总。使用 Python 的 `PairFlow.dispatch` 时，从首稿起指定 `require_archive=True`，后续按输入变化自动判断。

| 变更 | 重新执行 | 每题调用次数 | 修订 Token，原生 → LeanLink |
| --- | --- | ---: | ---: |
| 两份数据或共同规则 | 双侧核算和汇总 | 3 → 3 次 | — |
| 只改一侧数据 | 改动侧核算和汇总 | 3 → 2 次 | 7,944 → 5,971（−24.8%） |
| 只改汇总公式 | 汇总 | 3 → 1 次 | 7,923 → 3,919（−50.5%） |
| 原样打开 | 读取已验收结果 | 0 次新增调用 | 4 次重开均为 0 |

四个框架中，单侧和汇总变更各完成 3 对，12 份答案全部通过。6 对修订的总用量从 **15,867 降到 9,890 Token（−37.7%）**。首批另有两次请求受理后超时，用量未知。延长等待后用新题补测。

[查看成功、超时与补测明细](bench/codex-frameworks-20261213) · [脱敏回执](bench/codex-frameworks-20261213/receipts.json)

**已有可靠的分支缓存？** 按原生回执扣掉未变化的分审，保留原汇总，估算也是 9,890 Token。已有缓存的工作流可能省得很少，这项对比未单独实跑。

## 在哪里用

| 环境 | 从这里开始 |
| --- | --- |
| [Codex 插件](packages/codex/README.md#从源码安装) | 在对话中分审、验收和回查。Windows 也可直接打开预览包里的 `LeanLink.cmd`。 |
| [DeepSeek Harness](packages/harness-bundle/README.zh.md) | 在 `/orchestrator/local` 分派工单，在 `/collab` 查看记录与文件交付。 |
| [WorkBuddy](workbuddy/README.md) | 运行 `node workbuddy/install.mjs` 接入本地 MCP，保留原宿主调度。 |
| [其他 MCP 客户端](packages/leanlink-mcp) | 用 `node packages/leanlink-mcp/bin/server.mjs` 启动本地归档服务。 |

这里展示的是分支源码。[发布包](https://github.com/TaoruiLiu19/DSH-LLSA/releases)有独立版本，使用新接口请按源码指南安装。

## 哪些情况下值得用？

| 场景 | 实验结果 | 选择建议 |
| --- | --- | --- |
| [Codex 同线程续接](bench/codex-stability/README.md#同线程续接) | 原线程重发与只发本轮问题各得 144/144。协调器估费 $0.98908 → $0.35282（−64.33%）。 | 材料已获授权且保持不变时，复用原线程。 |
| [Harness 八文件交付](docs/experiments/2026-12-05-三臂对照/) | 原生多 Agent 与 LLSA 均得 100/100。总 Token 574 万 → 338 万，耗时 236 → 530 秒。 | 单次实验中，原生并行更快，LLSA 用量更低。 |
| [Codex 文件交付复测](bench/codex-stability/README.md#文件交付) | 新旧版各交付 24/24，严格得分 202/204 → 201/204。等分的五对中仅一对估费下降。 | 从零创作或一次性任务，先测单 Agent。 |

## 自己核算

```sh
node bench/codex-frameworks-20261213/verify.mjs
node scripts/bench-report.mjs --check
```

两条命令都在本地读取数据，无需模型额度。[自定义基准](bench/custom/README.md) · [架构图](docs/architecture/leanlink.zh.light.svg) · [许可协议](LICENSE)
