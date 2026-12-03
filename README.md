# DSH-LLSA

[English](README.en.md) · [Codex 实验](#codex-多轮续接实验) · [快速开始](#快速开始) · [复跑基准](#验证与开发)

**为 DeepSeek Harness 和 Codex 提供可核验的多智能体交接。** 每多一跳，如果 Agent 都重发任务、资料和历史，上下文就会被多个模型重复读入。后续轮次还可能继续携带这些副本，放大协调费用。

LeanLink 允许经过质量验证的结构化内容使用紧凑的表格或游程编码。跨 Agent 交接可以只传结论和引用，把原文留在宿主，验收或追问时按需取回。

## Codex 多轮续接实验

[![原线程只发变更与重发全文的对照。协调器估费下降 64.91%，三组严格得分均为 72/72。](bench/codex-continuation/codex-continuation.zh.png)](bench/codex-continuation/holdout.json)

在四道合成留出工单中，Codex 续接候选实现核对原线程后只发变更。相较同一线程每轮重发全文，按实测缓存估费，**短任务费用下降 32.01%，长任务下降 68.67%**。三组严格得分均为 **72/72**。

估费仅覆盖 Codex 协调器调用。将同一批调用按输入全部未命中重算，变更组相比原线程重发全文仍低 **54.99%**，相比每轮新开线程高 **3.65%**。[逐任务数据](bench/codex-continuation/holdout.json) · [复画脚本](bench/codex-continuation/figure.py)

## 实测费用与收益

<!-- bench:start -->
**在同一批短题中，协作税从约 9.8× 降至 3.5×。** 协作税 = 多智能体总费用 ÷ 同等单 Agent 费用。原版只计入已知费用，因此其倍数为下界。

| 架构 | 短任务估费（实测缓存） | 协作税 | 短任务估费（全未命中） | 长任务严格得分 |
| --- | ---: | ---: | ---: | ---: |
| 单 Agent（基准） | $0.03715 | 1.00× | $0.03715 | 65/72 |
| 原版 SuperAgent | ≥$0.36238 | ≥9.75× | ≥$0.38297 | 8/72 |
| DSH-LLSA（文件模式） | $0.13067 | 3.52× | $0.15973 | 32/72 |

三组短题严格得分均为 6/6。原版短题缺 1 条用量回执。费用以美元按报告固定费率估算，全未命中列用同一批已知调用，把缓存输入全部按未命中计价。长题严格得分要求答案和出处同时通过。来源为 [2026-11-26](https://github.com/TaoruiLiu19/DSH-LLSA/blob/b0a854a12f8932b66944188f6df5bc7e1dd3a6b2/README.md#长短任务实测) 的运行记录，汇总见 [对照数据](bench/comparison.json)。

### 编码压缩 · 同样内容的输入 token

分母为同一输入的普通 JSON token，紧凑表示包含解码指令 token。离线测试使用合成质量门控，展示编码潜力。最后一列是不提供质量证据时生产选择器的结果。

<details>
<summary>查看全部 16 条可复跑测量</summary>

| 夹具 | 分词器 | 选中编码 | JSON token | 编码后 token | 降幅 | 无证据时 |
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

### 引用化交接 · 跨跳字节与总费用

这组为 LangGraph、AutoGen 和 CrewAI 的 6 对长任务运行。每一行按原样交接组的对应合计作分母。交接字节仅统计应用层传输，费用列覆盖整组已计量模型调用。

| 指标 | 原样交接 | 引用化交接 | 变化 |
| --- | ---: | ---: | ---: |
| 交接字节 | 205706 | 2808 | -98.63% |
| 模型总 token | 884995 | 885589 | +0.07% |
| 总估费（实测缓存） | $0.66321 | $0.51976 | -21.63% |
| 总估费（全未命中） | $0.83888 | $0.82175 | -2.04% |

严格得分为 212/216 → 213/216。费用是回执估算。原始汇总见 [实验记录](bench/comparison.json)，离线编码结果见 [bench/results.json](bench/results.json)。
<!-- bench:end -->

## 适用边界

- 小任务、单文件改动或不要求核验证据时，从单 Agent 开始。在有效执行用量相同、没有可复用证据时，多出的协调调用必然增加费用。
- 优先考虑能独立分工、结果可核验的短中程任务，例如从多份材料提取事实、核对结构化记录并给出出处。先用自己的任务验证完成质量与总估费。
- 长任务组尚未达到严格交付标准。多轮文件生成、持续纠错和需要重新验收的任务，仍应逐轮检查成品。缓存命中和重试都会改变实际总费用。

## 快速开始

需要 Node.js 和 npm，具体版本见 [package.json](package.json#L7)。下载源码并安装。

```sh
git clone https://github.com/TaoruiLiu19/DSH-LLSA.git
cd DSH-LLSA
npm ci
npm run build
npm start
```

1. 打开终端输出的本机认证链接，在 Harness 设置里配置模型。
2. 进入同一站点的 `/orchestrator/local`。提交一个可核验的小任务，明确预期输出和验收规则。
3. 在 `/collab` 查看本次协作，并从任务页下载已验收文件。需要文件交付时，声明工作区内的相对输出路径，将原始资料添加为只读输入。

已经使用 Harness Web？请看 [组合插件安装](packages/harness-bundle/README.zh.md)。源码和归档安装方式见 [GitHub Releases](https://github.com/TaoruiLiu19/DSH-LLSA/releases)。

### 在 Codex 上使用同一协议

DSH 和 Codex 都能按 LeanLink 协议保存版本化工单、简短结果和原文引用。DSH 包把协议接入 Harness 工单与协作页面。Codex 包通过本机插件和 MCP 工具存取证据、回查步骤，仍由 Codex 调度 Agent。两种宿主分别保管状态、权限和用量。见 [LeanLink for Codex 安装与示例](packages/codex/README.md)。

## 自助核算费用

**跑之前估预算。** 在源码目录运行以下命令，或用 `--file task.txt` 读取任务文档。区间按低、高两种调用次数重读任务描述，并加上每次指定的输入和输出预算。不调用模型。系统提示、工具、附件和历史开销需计入 `--extra-input-per-call`。运行 `npm run estimate -- --help` 查看参数。

```sh
npm run estimate -- "对照两份记录，按条给出差异与出处" --output-per-call 600
```

**跑之后查回执。** 在已完成本机认证的 Harness 浏览器中，访问同一站点的 `/collab/api/runs/<runId>/usage.json`。可从 `/collab/api/runs` 找到工单的运行 ID。文件逐次列出已记录用量、价格快照及缓存读入、未命中读入、缓存写入和输出的估算分项。`estimated` 表示估算所需数据齐全，`partial` 表示部分用量缺失，`unpriced` 表示缺少可用的价格快照。该文件仅覆盖所选 run，单独记录的共享协调调用需另外归属。要让新调用留有价格快照，使用 [费率配置样例](examples/money-policy.example.json) 并通过 `DSH_LLSA_MONEY_POLICY` 指向本机配置，重启后开始新的试验。

**对比你自己的任务。** 使用 [自定义基准模板](bench/custom/README.md)，对匹配的成品按同一规则打分，并生成费用、协作税和完成度表。

## 架构

| 包 | 职责 |
| --- | --- |
| [codex](packages/codex) | Codex 工单与本机证据归档 |
| [dsh-collab](packages/dsh-collab) | LeanLink 编码、交接、验收和费用回执 |
| [harness-bundle](packages/harness-bundle) | Harness Web 组合安装入口 |
| [launcher](packages/launcher) | 启动锁定版本的本机 Harness |
| [superagent](packages/superagent) | 工单编排、子 Agent 执行与文件交付 |
| [web-collab](packages/web-collab) | 可选网页咨询，默认关闭 |

实时状态浮窗在独立的 [dsh-hud](https://github.com/TaoruiLiu19/dsh-hud) 仓库维护。

## 验证与开发

```sh
npm run bench
npm run bench:check
npm run check
npm run typecheck
npm test
npm run build
```

`bench` 重算编码 token 并更新双语收益表。`bench:check` 复算并对照已提交的结果与 README，CI 同样执行这道检查。表中的历史模型实测由已保存的运行记录汇总。重新采集供应商回执需要另行运行模型任务。

[MIT 许可证](LICENSE)
