# DSH-LLSA

[English](README.en.md) · [安装方式](#选择安装方式) · [实测数据](#实测费用与收益) · [架构](#架构) · [复跑基准](#验证与开发)

**让多个 Agent 分工，每次只交接核验所需的结论和证据。** LeanLink 保存原文、输入版本和验收记录。下一位 Agent 可先看简短结论，有疑问时按引用回查原文。

- **DeepSeek Harness** 负责派发工单、核对产物与回执，适合需要分工和文件交付的任务。[Harness 安装](#选择安装方式)
- **Codex** 支持独立安装 LeanLink。可在同一对话中分派分支任务、记录验收和回查历史结果。[下载 Codex 0.4.2](https://github.com/TaoruiLiu19/DSH-LLSA/releases/download/codex-v0.4.2/dsh-llsa-codex-0.4.2.tgz) · [本机测试](packages/codex/README.md#本地验证)
- **WorkBuddy** 通过本机 MCP 接入协作技能。[接入指南](workbuddy/README.md) · [展示页](https://llsa-collab-tool.app.workbuddy.host/?sharecode=3OOYNBI2HL)

## 架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/leanlink.zh.dark.svg">
  <img src="docs/architecture/leanlink.zh.light.svg" alt="DSH-LLSA 架构。Harness 工单由 SuperAgent 调度，DSH Collab 保存证据与短引用。其他宿主通过同一个 LeanLink MCP 归档和回查。">
</picture>

DSH 的 SuperAgent 派单并验收，LeanLink 用短引用交接证据。Codex 和 WorkBuddy 通过本机 MCP 归档分支结果和验收记录。每个宿主管理自己的 Agent 调度、权限和模型用量。

[下载交互图](docs/architecture/leanlink.zh.html?raw=true)后用浏览器打开，可点开节点看源码，也能沿箭头追踪交接。[在 Harness 跑一个工单](#选择安装方式) · [安装 Codex 插件](packages/codex/README.md#安装) · [WorkBuddy 展示页](https://llsa-collab-tool.app.workbuddy.host/?sharecode=3OOYNBI2HL)

## 实测费用与收益

<!-- bench:start -->
### 2026-12-06 · 从零制作网页游戏

三组各自从空目录制作《Neon Relay》，然后增加关卡与触控，再修正失焦暂停和本地存档。单 Agent 和 LLSA 都交齐三轮，成品同为 **100/100**。这一次 LLSA 估费低 **72.94%**，用时多 **6 分 36 秒**。

| 单 Agent | 上游 SuperAgent（本地适配） | DSH-LLSA |
| --- | --- | --- |
| [![单 Agent · Neon Relay](bench/readme-figures/neon-relay-single.png)](bench/readme-figures/neon-relay-single.png) | [![上游 SuperAgent（本地适配） · Neon Relay](bench/readme-figures/neon-relay-upstream.png)](bench/readme-figures/neon-relay-upstream.png) | [![DSH-LLSA · Neon Relay](bench/readme-figures/neon-relay-llsa.png)](bench/readme-figures/neon-relay-llsa.png) |

| 架构 | 成品分 | 正式交付 | 耗时 | 实测缓存估费 | 全未命中估费 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 单 Agent | 100/100 | 3/3 | 13 分 32 秒 | $1.31514 | $1.35624 |
| 上游 SuperAgent（本地适配） | 39/100 | 0/3 | 25 分 0 秒（超时） | $0.41246 | $0.43362 |
| DSH-LLSA | 100/100 | 3/3 | 20 分 8 秒 | $0.35582 | $0.41305 |

LLSA 的 Sol 用量从 602,021 降到 133,496 token，团队总用量从 602,021 增至 1,362,933 token。更多工作交给单价更低的 Luna。把缓存输入全部按未命中重算，LLSA 在同等交付下的估费仍低 **69.54%**。

每组跑 1 次，统一上限为 60 次调用、25 分钟和 $2 估费。14 项离线浏览器检查对停止时保存的游戏文件评分。原版的 39 分来自第一轮未送达的文件。LLSA 使用生产构建，实验接线包含工作区验收、回执转发、源码去重和阶段预算预留。[逐项检查与用量账本](bench/readme-game-20261206.json)

### 2026-12-06 · 原题从头复跑

从原基准选取一题比赛记录核对、一题四轮拨款核对。每组使用独立工作区和新会话，沿用原评分器。单 Agent 使用 Sol high。原版和 LLSA 保留各自的工单流程，分别启动同一套 Codex 测试网关，配置 Sol high 与 Luna xhigh。费用按收到的模型用量折算。[本次 LLSA 源码 d1c028d](https://github.com/TaoruiLiu19/DSH-LLSA/tree/d1c028dd32fe7394c4e5e54233f53841c3b6a9f2)

**短题同分，按现行默认工单预算运行的 LLSA 估费比原版 SuperAgent 低 20.22%，用时 214 秒，原版用时 121 秒。LLSA 的长题正式送达 4/4 轮，严格得分 32/32。**

[![从头复跑的严格得分和正式送达对照](bench/readme-figures/native-rerun.zh.png)](bench/readme-retest-20261206.json)

| 题目 | 架构 | 正式送达 | 答案正确 | 严格得分 | 调用 / 缺回执 | 实测缓存估费 | 全未命中估费 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 短题 · 比赛记录核对 | 单 Agent | 1/1 | 3/3 | 3/3 | 1 / 0 | $0.02002 | $0.02002 |
| 短题 · 比赛记录核对 | 原版 SuperAgent | 1/1 | 3/3 | 3/3 | 8 / 0 | $0.17272 | $0.18819 |
| 短题 · 比赛记录核对 | DSH-LLSA（旧工单上限） | 0/1 | 0/3 | 0/3 | 8 / 0 | $0.15284 | $0.16233 |
| 短题 · 比赛记录核对 | DSH-LLSA（现行默认预算） | 1/1 | 3/3 | 3/3 | 8 / 0 | $0.13779 | $0.14085 |
| 长题 · 拨款核对 | 单 Agent | 4/4 | 32/32 | 28/32 | 4 / 0 | $0.11677 | $0.11677 |
| 长题 · 拨款核对 | 原版 SuperAgent | 3/4 | 21/32 | 21/32 | 37 / 1 | ≥$1.10838 | ≥$1.20469 |
| 长题 · 拨款核对 | DSH-LLSA（旧工单上限） | 0/4 | 0/32 | 0/32 | 8 / 0 | $0.31113 | $0.31836 |
| 长题 · 拨款核对 | DSH-LLSA（现行默认预算） | 4/4 | 32/32 | 32/32 | 31 / 0 | $0.79075 | $0.90219 |

单 Agent 本轮两题估费最低。长题中，LLSA 相对单 Agent 多通过 4 项严格核验，估费为单 Agent 的 6.77 倍。

同一道拨款题，历史 LLSA 严格得分为 24/32，本次按现行默认预算为 32/32。使用旧预算的两个 LLSA 工单均在第一轮触及 token 上限，短题草稿已通过 3/3 项，但未送达。不同预算下的变化同时反映了预算和运行差异。

严格得分同时要求答案与出处正确，未正式送达的轮次按零分计。每题每组各跑一次。估费计入有用量的失败调用，≥ 表示缺用量时的已知下界。LLSA 对照沿用 300,000 token 的旧工单上限，另按当前 20,000,000 token 的默认工单上限补跑。两次均限制在 42 次调用、25 分钟和 $2 估费以内。

[复跑汇总、逐轮核验与用量](bench/readme-retest-20261206.json)

### 历史基准 · 费用与正式交付

[![两道短题同分时的估费差异](bench/readme-figures/native-short.zh.png)](bench/comparison.json)

| 架构 | 两道短题严格得分 | 实测缓存估费 | 协作税 | 全未命中估费 |
| --- | ---: | ---: | ---: | ---: |
| 单 Agent | 6/6 | $0.03715 | 1.00× | $0.03715 |
| 原版 SuperAgent | 6/6 | ≥$0.36238 | ≥9.75× | ≥$0.38297 |
| DSH-LLSA | 6/6 | $0.13067 | 3.52× | $0.15973 |

协作税是同批任务的估费除以单 Agent 估费。原版短题缺一条用量回执。全未命中列用同一批调用，将缓存输入按未命中单价重算。

[![两道长题的严格得分和正式送达](bench/readme-figures/native-long.zh.png)](bench/comparison.json)

| 架构 | 长题正式送达 | 长题严格得分 |
| --- | ---: | ---: |
| 单 Agent | 9/9 | 65/72 |
| 原版 SuperAgent | 1/9 | 8/72 |
| DSH-LLSA | 4/9 | 32/72 |

当时的 LLSA 有 5 轮未正式送达，已送达的 32 项全部通过。原始记录来自 [2026-11-26](https://github.com/TaoruiLiu19/DSH-LLSA/blob/b0a854a12f8932b66944188f6df5bc7e1dd3a6b2/README.md#长短任务实测)，使用 a93207a 构建。

### 接入其他框架 · 同题前后对照

[![三个外部框架各两对长题的估费变化](bench/readme-figures/external-cost.zh.png)](bench/comparison.json)

LangGraph、AutoGen 和 CrewAI 共 6 对历史长题。交接字节统计应用层传输，模型 token 和费用统计整组调用。实测与全未命中估费显示了缓存折扣的影响。

| 指标 | 原样交接 | 引用交接 | 变化 |
| --- | ---: | ---: | ---: |
| 交接字节 | 205,706 | 2,808 | -98.63% |
| 模型总 token | 884,995 | 885,589 | +0.07% |
| 总估费（实测缓存） | $0.66321 | $0.51976 | -21.63% |
| 总估费（全未命中） | $0.83888 | $0.82175 | -2.04% |

严格得分 212/216 → 213/216，其中有单题增费。百分比以各自的原样交接组为分母。[逐框架数据](bench/comparison.json)

[DSH 图表源码](bench/readme-native-figures.py) · [外部框架图表源码](bench/readme-external-figure.py)

<details>
<summary>离线编码测量 · 同样内容需要多少输入 token</summary>

分母是相同内容的普通 JSON token。紧凑表示计入解码指令，合成质量门控用于测量编码潜力。最后一列给出生产选择器缺少质量证据时的结果。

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

[离线编码数据](bench/results.json)

</details>
<!-- bench:end -->

## 同一个工单，后续只发改动

[![原线程只发变更与重发全文的对照。协调器估费下降 64.91%，三组严格得分均为 72/72。](bench/codex-continuation/codex-continuation.zh.png)](bench/codex-continuation/holdout.json)

资料改了一处，Codex 续接适配器可以先核对工单和原线程，再发送改动。在四道模拟工单中，相比在原线程重发全文，只发改动的估费低了 **64.91%**。每轮新开线程、原线程重发全文和原线程只发改动三组的严格得分均为 **72/72**。

这些费用只算 Codex 协调器。把所有输入按缓存未命中重算，只发改动比在原线程重发全文低 **54.99%**，比每轮新开线程高 **3.65%**。[逐任务数据](bench/codex-continuation/holdout.json) · [绘图脚本](bench/codex-continuation/figure.py)

## 从哪类办公任务开始

[![办公任务适配度雷达图。审阅核对 92 分，数据核算 89 分，制作表格 83 分，资料检索 77 分，制作演示文稿 68 分，内容写作 63 分。](bench/codex-continuation/office-work-fit.zh.png)](bench/codex-continuation/office-fit.json)

可以先试审阅、核算和表格这类有资料可查、结果好核对的任务。例如，让几个 Agent 各自查一份材料，再汇总差异和出处。雷达图是按资料复用、结果可核对、分工空间和多轮修订打出的自制适配评分，统一折算到 **0–100 分**。[评分细项](bench/codex-continuation/office-fit.json) · [绘图脚本](bench/codex-continuation/radar.py)

## 适用边界

- 只改一个文件，或任务无需查证据时，可以先用单 Agent。执行量相近、又没有可复用资料时，多一轮协调就多一笔费用。
- 有几份资料需要交叉核对时，可以让 Agent 分开读，再把差异和出处放在一起核对。值得先用手头的小任务试一次，再看成品和总估费。
- 需要反复改成品时，逐轮核对文件、评分和送达回执。缓存命中、重试和协作调用都会影响总费用。

## 选择安装方式

| 使用环境 | 下载 | 运行要求 |
| --- | --- | --- |
| 新装或固定版本的 Harness | [完整组合包](https://github.com/TaoruiLiu19/DSH-LLSA/releases/download/v0.4.2/dsh-llsa-0.4.2.tgz) | Node.js 24.11+、npm 11+ |
| 已有 Harness Web | [Harness 插件包](https://github.com/TaoruiLiu19/DSH-LLSA/releases/download/v0.4.2/dsh-llsa-harness-bundle-0.4.2.tgz) | DSH 0.2.2 系列，宿主提供 `@deepseek-ai/*` |
| Codex | [Codex 独立插件包](https://github.com/TaoruiLiu19/DSH-LLSA/releases/download/codex-v0.4.2/dsh-llsa-codex-0.4.2.tgz) | Node.js 24.11+、支持本地插件的 Codex |
| WorkBuddy | [源码适配包](workbuddy/README.md) | 支持本机 MCP 的 WorkBuddy |

Harness 的 `v0.4.2` 存档附有 [SHA256SUMS](https://github.com/TaoruiLiu19/DSH-LLSA/releases/download/v0.4.2/SHA256SUMS)。[Codex 独立发布](https://github.com/TaoruiLiu19/DSH-LLSA/releases/tag/codex-v0.4.2)采用单独标签。需要主分支上的 [PR #2 工单交付与续修改动](https://github.com/TaoruiLiu19/DSH-LLSA/pull/2)时，从下方源码构建。

### A. 组合包：自带 Harness（约 250 MB）

适合第一次用，或者要一个不随宿主升级漂移的环境。它按锁文件安装指定版本的 Harness，不和机器上已有的 DSH 共用。

```sh
tar -xzf dsh-llsa-0.4.2.tgz
cd package
npm ci
npm start
```

从源码构建也可以：

```sh
git clone https://github.com/TaoruiLiu19/DSH-LLSA.git
cd DSH-LLSA
npm ci
npm run build
npm start
```

1. 打开终端输出的本机认证链接，在 Harness 设置里配置模型。
2. 进入同一站点的 `/orchestrator/local`，提交一个可核验的小任务，写清预期输出和验收规则。
3. 在 `/collab` 查看本次协作，并从任务页下载已验收文件。需要文件交付时，声明工作区内的相对输出路径，将原始资料添加为只读输入。

### B. 已有 DSH：装成插件（约 27 MB，十秒级）

用当前 Harness CLI 创建专用配置，再装协作插件。若已有 `llsa` 配置，可为这次安装另取一个名称。

```sh
dsh --profile llsa --from-default-profile web --dump-config
dsh plugin --profile llsa add "<绝对路径>/dsh-llsa-harness-bundle-0.4.2.tgz"
dsh --profile llsa --host "127.0.0.1" --port "3095" --no-open
```

实测：一个新配置装完约 **27 MB / 8 个包 / 9 秒**，启动后 `/orchestrator/local` 和 `/collab` 都能打开。

两点容易误会的地方：

- **PowerShell 里数字参数要加引号。** `--port 3095` 会被 PowerShell 当作整数传给 `dsh.ps1` 的转发逻辑，报 `error: --port must be a number, got "--no-open"`；写成 `--port "3095"` 即可。cmd 里不受影响。
- **`pnpm peers check` 会列出 6 个 missing peer，这是预期的。** `@deepseek-ai/*` 由 Harness 宿主在运行时提供，不装进配置，红叉不影响加载。

详细步骤见 [组合插件安装](packages/harness-bundle/README.zh.md)。插件声明的是 `>=0.2.2-rc.1 <0.3.0` 的 peer 范围，同一基线内的预发布版本可以加载；跨到别的基线会拒绝启动，避免在未验证的宿主上跑坏状态。

### C. 只用 Codex：本地插件（73 KB）

归档包含 MCP 服务、技能、续接适配器和插件清单。服务通过本机标准输入输出与 Codex 通信。下载后在准备保留的目录解包并登记本机插件市场。

```sh
tar -xzf dsh-llsa-codex-0.4.2.tgz
codex plugin marketplace add ./package
codex plugin add leanlink-codex@dsh-llsa-codex
codex plugin list --marketplace dsh-llsa-codex --json
```

列表显示 `installed` 和 `enabled` 为 `true` 后，打开新的 Codex 会话，在 `$` 技能菜单选择 `leanlink-codex:leanlink`。归档文件默认保存在 `~/.leanlink-codex/`。源码安装和无需调用模型的自检见 [LeanLink for Codex 指南](packages/codex/README.md#本地验证)。

### D. WorkBuddy：一键接入（源码适配包）

不用装 DSH。在仓库根目录运行 `node workbuddy/install.mjs`，脚本会注册本地 `leanlink` MCP、安装协作技能并做冒烟验证；之后在 WorkBuddy 连接器管理页给 `leanlink` 点 Trust 即可。还可用 [LLSA 协作团](https://www.workbuddy.cn/work/launch/?sharecode=6qfb43aAb1Lm8EHJp3DVyWv83SwTAuIL-JZ1uHNDGGh7p9qmiPwNsnpyUggtnCVT&expertname=LLSA+%E5%8D%8F%E4%BD%9C%E5%9B%A2&buddy_type=workbuddy) 专家包，直接在专家中心分工、验收和回查。专家包自带 LeanLink MCP 服务与配置脚本，首次使用时会自动检查并配置，只需在连接器页点一次 Trust，不必先跑上面的脚本。详见 [WorkBuddy 适配说明](workbuddy/README.md)。

想先看效果，可以打开 [WorkBuddy 静态展示页](https://llsa-collab-tool.app.workbuddy.host/?sharecode=3OOYNBI2HL)。它只展示介绍、实测数据和上手步骤，**不提供在线使用**；要真正用起来，按上面的脚本在本机安装。

## 自助核算费用

**跑之前估预算。** 在源码目录运行以下命令，或用 `--file task.txt` 读取任务文档。区间按低、高两种调用次数重读任务描述，并加上每次指定的输入和输出预算。不调用模型。系统提示、工具、附件和历史开销需计入 `--extra-input-per-call`。运行 `npm run estimate -- --help` 查看参数。

```sh
npm run estimate -- "对照两份记录，按条给出差异与出处" --output-per-call 600
```

**跑之后查回执。** 在已完成本机认证的 Harness 浏览器中，访问同一站点的 `/collab/api/runs/<runId>/usage.json`。可从 `/collab/api/runs` 找到工单的运行 ID。文件逐次列出已记录用量、价格快照及缓存读入、未命中读入、缓存写入和输出的估算分项。`estimated` 表示估算所需数据齐全，`partial` 表示部分用量缺失，`unpriced` 表示缺少可用的价格快照。该文件仅覆盖所选 run，单独记录的共享协调调用需另外归属。

用实际费率填写 [费率配置样例](examples/money-policy.example.json) 中的 `prices`，设置 `DSH_LLSA_USAGE_PRICES` 指向该文件后重启。插件在每次新请求发出前保存费率，估费模式无需开启预算限额。`DSH_LLSA_MONEY_POLICY` 可单独设置预算。已注册的本地回环模型默认按零远程 API 单价估算，本机算力和代理上游的费用由使用方另外核算。缺少用量的本地请求仍标记为 `partial`。

**对比你自己的任务。** 使用 [自定义基准模板](bench/custom/README.md)，对匹配的成品按同一规则打分，并生成费用、协作税和完成度表。

## 各组件做什么

| 包 | 职责 |
| --- | --- |
| [codex](packages/codex) | Codex 工单与本机证据归档 |
| [workbuddy](workbuddy) | WorkBuddy 一键安装、协作技能与专家团 |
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
