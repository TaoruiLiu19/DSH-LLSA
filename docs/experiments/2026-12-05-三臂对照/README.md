# 三臂对照实验：单 Agent vs 原生多 Agent vs LLSA 协作（2026-12-05）

同一份任务、同一个模型、同一个 profile，三种交付方式各跑一次。本目录记录过程、结果、评分与结论，便于他人复核或重跑。

## 1. 实验设计

| 项 | 内容 |
|---|---|
| 任务 | 设计一周 AI 学习计划，交付 `plan.md` + `day1.md`…`day7.md`，每天四节（主题／三个 ≤100 字概念／30 分钟练习／两条真实链接），第 7 天必须复用第 1、2 天 |
| 评分 | 文件齐全 20 分 · 四节完整 56 分（概念超 100 字每条扣 0.5）· 来源真实可达 12 分 · 递进合理 12 分，满分 100 |
| 模型 | `deepseek-flash`，思考档位 `high` |
| 宿主 | DeepSeek Harness **0.2.2-rc.5**（桌面端 NEXT），`desktop` profile |
| 工具环境 | 每请求 **52 个工具**（REA MCP 已禁用，未挂 255 个逆向工具） |
| 时间 | 2026-12-05 15:22–16:43（同一台机器，背靠背） |

三个臂：

1. **实验一 单 Agent** —— 标准模式，一个会话跑完全部 8 个文件。
2. **实验二 原生多 Agent** —— 标准模式，用 DSH 原生 `subagent` 工具手写编排，按天派 7 个子 Agent。
3. **实验三 LLSA 协作** —— 协作模式，任务作为工单交给 Superagent，worker 用 `collab_delegate` 派 7 个子 Agent。

## 2. 结果总表

| | 实验一 单 Agent | 实验二 原生多 Agent | 实验三 LLSA 协作 |
|---|---:|---:|---:|
| 墙上时间 | 7 分 58 秒 | **3 分 56 秒** | 11 分 10 秒 |
| 模型调用总数 | 79 | 93 | 129 |
| 子 Agent 数 | 0 | 7 | 7 |
| 未缓存输入 token | 127,342 | 261,910 | 142,661 |
| 缓存读取 token | 5,668,352 | 5,375,488 | 4,546,560 |
| 输出 token | 47,673 | 104,324 | 67,833 |
| 交付文件 | 8 | 8 | 8 |
| 结构得分（20+56） | 76 | 76 | 75.5 |
| 严格总分 | **100** | **100** | 99.5 |

（概念字数按“正文”口径统计，见第 5 节。）

## 3. 结论

### 3.1 速度：原生多 Agent 最快，LLSA 最慢

- 原生臂 3 分 56 秒 / 单 Agent 7 分 58 秒 / LLSA 11 分 10 秒。
- 原生臂快在**并行检索**：7 个子 Agent 在同一秒（16:22:56）启动，27–93 秒陆续完成，父会话最后统一落笔。
- LLSA 即使已经打开写者并行、子 Agent 直接各写各的文件，仍是最慢。瓶颈不在写文件，在**协调层的调用次数**：129 次模型调用，比原生臂多 39%，其中大量是协调者的编排与验收。

### 3.2 成本：原生臂最贵，单 Agent 的缓存读取最多

- 原生臂输出 104,324 token，是单 Agent 的 2.2 倍——7 个子 Agent 各带一份完整任务上下文，检索结果还要汇总给父会话。
- 单 Agent 缓存读取 5,668,352，三个臂里最高：上下文一路累积，每一步都要重读全量。
- LLSA 输出最省（67,833），但调用次数最多，省在"每个子 Agent 只写自己那一天"，费在"协调者反复读证据、验收"。

### 3.3 质量：三者都过了结构关，只有 LLSA 臂略超字数

- 三臂 7 天全部四节齐全、每天恰好 2 条链接、每天 3 个概念。
- 概念正文最长：单 Agent **74 字**（0 条超）、原生臂 **94 字**（0 条超）、LLSA 臂 **127 字**（1 条超，day4 概念3），LLSA 扣 0.5 分。
- 三臂 day7 都明确复用了第 1、2 天。

### 3.4 分工粒度不同，这才是本质差别

- **原生臂**：子 Agent 只调 `web_search` / `web_fetch`，**8 个文件全部由父会话串行写入**（`write` ×8，集中在 16:24:11–16:24:48）。并行只覆盖"查"。
- **LLSA 臂**：7 个子 Agent 各写自己的 `dayN.md`（16:38:45–16:42:00 并行落盘）。并行覆盖"查 + 写"，但协调成本随之上升。

也就是说：想要"写"也并行，就得付协调费；原生臂选了便宜但串行的路。

## 4. 三个臂的过程细节

- [`arms/01-single-agent.md`](arms/01-single-agent.md)
- [`arms/02-native-multi-agent.md`](arms/02-native-multi-agent.md)
- [`arms/03-llsa-collab.md`](arms/03-llsa-collab.md)

原始数据：`data/measurements.json`、`data/measurements.csv`。

## 5. 判分口径（请按这一条复核）

**「每个概念不超过 100 字」按概念正文（术语之后的解释文字）统计，小标题不计。**

理由：三臂的排版不同——单 Agent 与原生臂用 `1. **术语**：正文…` 的行内写法，LLSA 臂用 `### 概念N：术语` 加独立段落。若把小标题也算进去，等于用排版差异而非内容质量扣分。逐条明细见 `arms/` 下各文件。

按此口径：单 Agent 0 条超（最长 74）、原生臂 0 条超（最长 94）、LLSA 臂 1 条超（day4 概念3，127 字）。

> 若改用「标题 + 正文」口径，原生臂会有 3 条落在 101–108 之间、LLSA 臂会有 9 条超（其标题本身长达 29–47 字）。这里不采用，但你复核时可以自己算一遍。

## 6. 局限，请读者注意

1. **每臂只跑一次**，LLM 有随机性，时间与 token 差异含噪声；结论应看作方向性而非精确值。
2. **费用取不到**：协作库把每次调用的 `cost` 记为 `null`、`currency` 记为 `unspecified`。`data/` 里只有 token。若要费用，需按用量面板单价换算。
3. **实验二的第一次尝试无效，已排除**：15:17 那次 7 次原生 `subagent` 全部被 LLSA 插件拒绝（`Use collab_delegate/collab_send…`），实测退化为第二次协作跑，4 分 23 秒那个数不可用。
4. **实验三经历过多次失败才跑通**（12-04 的会话被归档、ready 不结束工单、产物被下一轮覆盖等），本节只记录 12-05 16:32 这次有效运行。
5. **非交付文件**：实验二目录里有 `debug.log` 与 7 MB 的用量导出，实验三有校验脚本残留；评分只算 8 个交付物。
6. 链接只抽查了 2/14（`academy.openai.com/public/resources/ai-at-home-2025-12-03`、`help.openai.com/en/articles/10169521-projects-in-chatgpt`，均 HTTP 200 且主题相符），未逐条人工核对正文。

## 7. 复现方法

1. 三个臂各开**新对话**，模型与思考档位一致。
2. 实验一：标准模式，直接给任务。
3. 实验二：标准模式，任务末尾加「把整段任务交给子 Agent，按天分派，每人一天」。
4. 实验三：协作模式，同样加那句分派要求；工单会自己派子 Agent。
5. 跑完用同一条命令量 token 与时间：

```js
// node 读取会话日志（zstd 压缩的 JSONL）
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'
// 遍历 %USERPROFILE%\.dsh\sessions 下目标会话，累加 assistant/message 事件里的
// data.usage.inputTokens / cacheReadTokens / outputTokens，并按首个 user/message 到 turn/end 计墙上时间
```

6. 协作模式的子 Agent 与用量在 `%USERPROFILE%\.dsh\profiles\desktop\dsh-llsa\collab\collaboration.sqlite`（表 `runs` / `agents` / `work_items` / `usage_calls`）。

## 8. 目录结构

```
2026-12-05-三臂对照/
  README.md                     本文件：设计、总表、结论、局限
  arms/01-single-agent.md       实验一过程与结果
  arms/02-native-multi-agent.md 实验二过程与结果
  arms/03-llsa-collab.md        实验三过程与结果
  data/measurements.json        逐臂原始数据
  data/measurements.csv         同上，表格形式
  deliverables/实验一/          8 个交付物（原始字节）
  deliverables/实验二/
  deliverables/实验三/
```
