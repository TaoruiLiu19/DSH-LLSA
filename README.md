# DSH-LLSA

**用更强的模型规划和验收，让同等质量的交付更省钱。**

[English](README.en.md) · [安装方式](#选择安装方式) · [实测数据](#实测费用与收益) · [架构](#架构) · [复跑基准](#验证与开发)

主模型写清目标、分工和验收项，更经济的子模型按工单执行，回传简报、关键证据和短引用。LeanLink 让引用贯穿后续对话。主模型按验收项核对产物，追问或改稿时只展开所需的那一版证据，少读重复内容，验收有据可查。

![LLSA 协作流程示意。强主模型下达明确工单，子模型执行并用简报和短引用回传，主模型按需回查证据并核验交付。](docs/readme/leanlink-workflow.zh.png)

在 CrewAI 从零复现 HLRTF 的对照中，两组都完整交付并取得相同的严格评分，接入 LeanLink 后耗时和估费都更低。 [查看配对结果](#外部框架接入--crewai-从零复现-hlrtf)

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

[![网页游戏三组的成品分、正式交付、耗时与估费](bench/readme-figures/current-game.zh.png)](bench/readme-figures/current-game.zh.pdf)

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

[![短题与四轮长题的严格得分、交付和估费](bench/readme-figures/current-rerun.zh.png)](bench/readme-figures/current-rerun.zh.pdf)

| 题目 | 架构 | 正式送达 | 答案正确 | 严格得分 | 调用 / 缺回执 | 实测缓存估费 | 全未命中估费 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 短题 · 比赛记录核对 | 单 Agent | 1/1 | 3/3 | 3/3 | 1 / 0 | $0.02002 | $0.02002 |
| 短题 · 比赛记录核对 | 原版 SuperAgent | 1/1 | 3/3 | 3/3 | 8 / 0 | $0.17272 | $0.18819 |
| 短题 · 比赛记录核对 | DSH-LLSA（现行默认预算） | 1/1 | 3/3 | 3/3 | 8 / 0 | $0.13779 | $0.14085 |
| 长题 · 拨款核对 | 单 Agent | 4/4 | 32/32 | 28/32 | 4 / 0 | $0.11677 | $0.11677 |
| 长题 · 拨款核对 | 原版 SuperAgent | 3/4 | 21/32 | 21/32 | 37 / 1 | ≥$1.10838 | ≥$1.20469 |
| 长题 · 拨款核对 | DSH-LLSA（现行默认预算） | 4/4 | 32/32 | 32/32 | 31 / 0 | $0.79075 | $0.90219 |

单 Agent 本轮两题估费最低。长题中，LLSA 相对单 Agent 多通过 4 项严格核验，估费为单 Agent 的 6.77 倍。

严格得分要求答案与出处均正确，未送达的轮次按零分计。每题每组各跑一次，统一上限为 42 次调用、25 分钟和 $2 估费。LLSA 使用当前默认工单上限 20,000,000 token。估费计入有用量的失败调用，≥ 表示已知费用下界。

[复跑汇总、逐轮核验与用量](bench/readme-retest-20261206.json) · [绘图脚本](bench/readme-current-figures.py)

### 外部框架接入 · 同一首稿的六轮修订

LangGraph、CrewAI 和 AutoGen 各做一对互动网页修订。每对从同一份已验收的首稿开始，原生与 LeanLink 两组分别在独立会话完成 6 轮。图表统计修订阶段，估费按模型用量回执计算。

[![三个框架接入前后的 Sol 与 Luna 估费和提交字节](bench/readme-figures/interop-web-revisions.zh.png)](bench/readme-figures/interop-web-revisions.zh.pdf)

| 框架 | 修订验收 | 实测缓存估费 | 提交正文字节 |
| --- | ---: | ---: | ---: |
| LangGraph 1.2.24 | 6/6 → 6/6 | $0.38305 → $0.10465 (−72.68%) | 259,612 → 108,192 (−58.33%) |
| CrewAI 1.15.44 | 6/6 → 6/6 | $0.37542 → $0.14419 (−61.59%) | 259,092 → 108,757 (−58.02%) |
| AutoGen 0.7.5 | 6/6 → 6/6 | $0.37502 → $0.10083 (−73.11%) | 259,495 → 107,783 (−58.46%) |

**相同字节来自共用输入模板。** 同一交接方案下，Luna 每轮正文哈希在三个框架中一致，累计提交字节由 93,372 降为 17,961。网页部分核对了 12 个独立线程的 72 次调用，每轮的 Luna 回复均独立生成。正文按 UTF-8 计量，模型输入 token 以供应商回执为准。

首轮共用输入时，三个框架的 Luna 均计入 11,011 个输入 token。核对后续各轮的输入、缓存与输出三项，三框架的完整用量组合逐轮可区分。

浏览器独立复验中，6 个最终产物的文件哈希一致，去重后的 HTML 通过 8/8 项检查。此对照衡量统一一主一子流程中的接入效果。

<details>
<summary>PPT、代码和网页的九对修订记录</summary>

| 任务 | 框架 | 修订验收 | 实测缓存估费 | 全未命中估费 |
| --- | --- | ---: | ---: | ---: |
| 互动网页修订 | LangGraph | 6/6 → 6/6 | $0.38305 → $0.10465 (−72.68%) | $0.73944 → $0.32896 (−55.51%) |
| 互动网页修订 | CrewAI | 6/6 → 6/6 | $0.37542 → $0.14419 (−61.59%) | $0.73010 → $0.33117 (−54.64%) |
| 互动网页修订 | AutoGen | 6/6 → 6/6 | $0.37502 → $0.10083 (−73.11%) | $0.73100 → $0.33050 (−54.79%) |
| PPT 修订 | LangGraph | 6/6 → 6/6 | $0.20704 → $0.09904 (−52.16%) | $0.55335 → $0.29866 (−46.03%) |
| PPT 修订 | CrewAI | 6/6 → 6/6 | $0.18918 → $0.13492 (−28.68%) | $0.54831 → $0.29758 (−45.73%) |
| PPT 修订 | AutoGen | 6/6 → 6/6 | $0.20203 → $0.09822 (−51.38%) | $0.54555 → $0.29686 (−45.58%) |
| 代码修复 | LangGraph | 6/6 → 6/6 | $0.21112 → $0.07275 (−65.54%) | $0.52559 → $0.25835 (−50.84%) |
| 代码修复 | CrewAI | 6/6 → 6/6 | $0.20264 → $0.11356 (−43.96%) | $0.52268 → $0.26270 (−49.74%) |
| 代码修复 | AutoGen | 6/6 → 6/6 | $0.20396 → $0.07314 (−64.14%) | $0.52075 → $0.25874 (−50.31%) |

每百万 token 按未命中输入、缓存输入、输出依次估价。Sol 为 $2 / $0.10 / $10，Luna 为 $0.4 / $0.04 / $2。这是本组统一费率，首稿制作成本单独记录。[逐模型计量与核对记录](bench/readme-interop-revisions-20261206.json) · [绘图脚本](bench/readme-interop-figure.py)

</details>

#### 2026-12-06 · 同一网页的新会话复跑

本次沿用同一份验收首稿，重新创建 12 个独立模型线程，并核对 72 次调用。与归档重叠的线程为 0 个，重叠的调用为 0 次。

| 框架 | 修订验收 | 实测缓存估费 | 提交正文字节 | Luna 模型输入 token |
| --- | ---: | ---: | ---: | ---: |
| LangGraph | 6/6 → 6/6 | $0.37599 → $0.10026 | 258,844 → 107,979 | 118,911 → 73,365 |
| CrewAI | 6/6 → 6/6 | $0.38023 → $0.15817 | 258,777 → 107,992 | 140,462 → 77,415 |
| AutoGen | 6/6 → 6/6 | $0.38573 → $0.10255 | 259,004 → 107,928 | 140,480 → 73,468 |

三组均达到同等交付。合计估费 $1.14195 → $0.36098，低 **68.39%**。两组均按全未命中重算时低 **55.16%**。提交正文字节减少 **58.29%**，供应商输入 token 减少 **40.62%**。

[最新复跑与归档审计](bench/readme-interop-revisions-20261206.json)

### 外部框架接入 · CrewAI 从零复现 HLRTF

CrewAI 1.15.44 的两组各自从空目录和新模型会话开始，使用相同的 Sol high、Luna xhigh、宿主检查和独立评分。任务覆盖张量补全、去噪、快照光谱成像及命令行交付，使用 CPU 小样本。

**同等交付下，接入组用时少 8.72%，实测缓存估费低 15.13%，全未命中估费低 5.47%。**

![CrewAI 冷启动对照，展示耗时、估费及主子模型用量](bench/readme-figures/crewai-hlrtf.zh.png)

| 交接方式 | 正式交付 | 严格得分 | 耗时 | 模型调用 | 总 token | 实测缓存估费 | 全未命中估费 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 原生 | 3/3 | 100/100 | 13 分 51 秒 | 10 | 295,979 | $0.20207 | $0.38286 |
| LeanLink | 3/3 | 100/100 | 12 分 38 秒 | 12 | 341,452 | $0.17149 | $0.36190 |

Sol 输入减少 **16.46%**，总 token 增加 **15.36%**。Luna 多执行 2 次。宿主把 2 次可确定的校验失败直接退回执行端，相关回合跳过 Sol 审核。两组 Sol 实际调用数均为 5。

这是一次同等交付的配对。上一批接入组在快照阶段停机，只正式交付 1/3 阶段。修订后的共用验收增加了测量一致性检查，数据账本保留两批结果。

[逐模型用量与停机记录](bench/readme-crewai-hlrtf-20261206.json) · [绘图脚本](bench/readme-crewai-hlrtf-figure.py)

### 原生长任务 · PPT 制作与代码修正

PPT 从空目录制作五页可编辑演示文稿，再修订两次。代码任务从同一份四文件仓库起步，按三轮签署规则完成修复。两题各跑三组，每种架构一次。PPT 记最终产物分，代码记三轮独立检查累计分。

| 任务 | 架构 | 得分 | 正式交付 | 耗时 | 调用数 | 实测估费 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 从零制作 PPT | 单 Agent | 111/114 | 3/3 | 8 分 22 秒 | 15 | $0.62518 |
| 从零制作 PPT | 上游 SuperAgent | 0/114 | 2/3 | 25 分 0 秒 | 40 | $0.64974 |
| 从零制作 PPT | DSH-LLSA | 82/114 | 0/3 | 16 分 40 秒 | 17 | $0.09036 |
| 跨文件代码修正 | 单 Agent | 30/30 | 3/3 | 4 分 14 秒 | 10 | $0.30387 |
| 跨文件代码修正 | 上游 SuperAgent | 30/30 | 3/3 | 19 分 42 秒 | 42 | $0.75464 |
| 跨文件代码修正 | DSH-LLSA | 30/30 | 3/3 | 31 分 19 秒 | 46 | $1.38611 |

PPT 的高分成品来自单 Agent，上游最后一版未生成可打开的 PPTX，LLSA 停在首轮。首轮诊断只改副本中的分类标签，评分由 80/85 升到 85/85，用量为 0 次调用。代码三组交付质量相同，LLSA 本轮花费和耗时最高。其首轮早已通过 10/10 项隐藏检查，最终验收的是同一份文件。

[逐阶段验收与按模型计量](bench/readme-long-production-20261206.json)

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

Codex 续接工单时会核对原线程与证据版本。确认可续接后，适配器只发送本轮变更，并保留引用供 Agent 回查原文。[Codex 接入与验证](packages/codex/README.md#本地验证)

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

`bench` 重算编码 token 并更新双语收益表。`bench:check` 复算并对照已提交的结果与 README，CI 同样执行这道检查。模型实测表由已保存的用量回执生成。重新采集供应商回执需要另行运行模型任务。

[MIT 许可证](LICENSE)
