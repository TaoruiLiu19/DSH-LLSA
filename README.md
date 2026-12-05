# DSH-LLSA

[English](README.en.md) · [架构](#架构) · [适用场景](#从哪类办公任务开始) · [安装方式](#选择安装方式) · [WorkBuddy 展示页](https://llsa-collab-tool.app.workbuddy.host/?sharecode=3OOYNBI2HL) · [复跑基准](#验证与开发)

多个 Agent 一起做事时，可以先把简短结论和证据引用交给下一位。LeanLink 会保留原始资料，有疑问时随时回查。通过质量验证的结构化记录也可以用更紧凑的格式传递。DeepSeek Harness 和 Codex 都能用，Codex 插件可以独立安装；[WorkBuddy 端](workbuddy/README.md)可一键接入。

## 架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/leanlink.zh.dark.svg">
  <img src="docs/architecture/leanlink.zh.light.svg" alt="DSH-LLSA 架构。Harness 工单由 SuperAgent 调度，DSH Collab 保存证据与短引用。其他宿主通过同一个 LeanLink MCP 归档和回查。">
</picture>

在 DSH 里，SuperAgent 派单、验收，LeanLink 负责精简交接和保留证据。在 Codex、WorkBuddy 这类其他宿主里，Agent 通过同一个本机 MCP 保存分支结果和验收记录。DSH 有独立的工单档案，其他宿主共用一份 LeanLink 归档。

[下载交互图](docs/architecture/leanlink.zh.html?raw=true)后用浏览器打开，可点开节点看源码，也能沿箭头追踪交接。[在 Harness 跑一个工单](#选择安装方式) · [安装 Codex 插件](packages/codex/README.md#安装) · [WorkBuddy 展示页](https://llsa-collab-tool.app.workbuddy.host/?sharecode=3OOYNBI2HL)

## 同一个工单，后续只发改动

[![原线程只发变更与重发全文的对照。协调器估费下降 64.91%，三组严格得分均为 72/72。](bench/codex-continuation/codex-continuation.zh.png)](bench/codex-continuation/holdout.json)

资料改了一处，下次就只发那一处。我们用 Codex 的实验版本跑了四道模拟工单，对比每轮新开线程、在原线程重发全文，以及核对原线程后只发改动。相比在原线程重发全文，只发改动的估费低了 **64.91%**，三组的严格得分都是 **72/72**。

这些费用只算 Codex 协调器。把所有输入按缓存未命中重算，只发改动比在原线程重发全文低 **54.99%**，比每轮新开线程高 **3.65%**。[逐任务数据](bench/codex-continuation/holdout.json) · [绘图脚本](bench/codex-continuation/figure.py)

## 从哪类办公任务开始

[![办公任务适配度雷达图。审阅核对 92 分，数据核算 89 分，制作表格 83 分，资料检索 77 分，制作演示文稿 68 分，内容写作 63 分。](bench/codex-continuation/office-work-fit.zh.png)](bench/codex-continuation/office-fit.json)

可以先试审阅、核算和表格这类有资料可查、结果好核对的任务。例如，让几个 Agent 各自查一份材料，再汇总差异和出处。雷达图是按资料复用、结果可核对、分工空间和多轮修订打出的自制适配评分，统一折算到 **0–100 分**。[评分细项](bench/codex-continuation/office-fit.json) · [绘图脚本](bench/codex-continuation/radar.py)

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

- 只改一个文件，或任务无需查证据时，可以先用单 Agent。执行量相近、又没有可复用资料时，多一轮协调就多一笔费用。
- 有几份资料需要交叉核对时，可以让 Agent 分开读，再把差异和出处放在一起核对。值得先用手头的小任务试一次，再看成品和总估费。
- 需要反复改成品时，逐轮检查文件。上面的 DSH 长工单实验中，严格交付仍有限，缓存命中和重试也会改变最后的费用。

## 选择安装方式

三条发布通道共用一个版本号，装其中一条就够；WorkBuddy 走源码适配包。先按你的情况选：

| 你的情况 | 下载 | 装什么 | 前提 |
| --- | ---: | --- | --- |
| 还没装 DSH，或要固定版本 | 约 250 MB（归档 0.7 MB + 依赖） | 组合包 `dsh-llsa-<版本号>.tgz` | Node.js 24.11+、npm 11+ |
| 已经有 DSH Web | 约 27 MB（归档 0.4 MB + 依赖） | 插件 `dsh-llsa-harness-bundle-<版本号>.tgz` | DSH 0.2.2 系列；配置里能解析 `@deepseek-ai/*` |
| 只用 Codex | 73 KB（归档 23 KB，无依赖） | 插件 `dsh-llsa-codex-<版本号>.tgz` | Node.js；不需要 DSH |

三个归档在同一个 [GitHub Releases](https://github.com/TaoruiLiu19/DSH-LLSA/releases) 版本下，旁边有 `SHA256SUMS` 可核对。`<版本号>` 换成 Release 上的数字，当前是 `0.4.2`。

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

复用你现有的 Harness，只把协作层装进去。宿主版本不符时，退回上面的组合包。

```sh
dsh plugin --profile llsa add "<绝对路径>/dsh-llsa-harness-bundle-0.4.2.tgz"
dsh --profile llsa --host "127.0.0.1" --port "3095" --no-open
```

实测：一个新配置装完约 **27 MB / 8 个包 / 9 秒**，启动后 `/orchestrator/local` 和 `/collab` 都能打开。

两点容易误会的地方：

- **PowerShell 里数字参数要加引号。** `--port 3095` 会被 PowerShell 当作整数传给 `dsh.ps1` 的转发逻辑，报 `error: --port must be a number, got "--no-open"`；写成 `--port "3095"` 即可。cmd 里不受影响。
- **`pnpm peers check` 会列出 6 个 missing peer，这是预期的。** `@deepseek-ai/*` 由 Harness 宿主在运行时提供，不装进配置，红叉不影响加载。

详细步骤见 [组合插件安装](packages/harness-bundle/README.zh.md)。插件声明的是 `>=0.2.2-rc.1 <0.3.0` 的 peer 范围，同一基线内的预发布版本可以加载；跨到别的基线会拒绝启动，避免在未验证的宿主上跑坏状态。

### C. 只用 Codex：本地插件（73 KB）

不装 DSH。这个包里只有 MCP 服务、技能和插件清单，没有 npm 依赖。

```sh
tar -xzf dsh-llsa-codex-0.4.2.tgz
codex plugin marketplace add ./package
codex plugin add leanlink-codex@dsh-llsa-codex
```

DSH 和 Codex 都按 LeanLink 协议保存版本化工单、简短结果和原文引用，但由各自的宿主调度 Agent、保管状态、权限和用量。见 [LeanLink for Codex 安装与示例](packages/codex/README.md)。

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
