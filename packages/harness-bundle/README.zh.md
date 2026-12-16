# DSH-LLSA Harness 组合插件

[English](README.md) · [下载 Release](https://github.com/TaoruiLiu19/DSH-LLSA/releases) · [自带 Harness 的组合包](https://github.com/TaoruiLiu19/DSH-LLSA#readme)

在已有的 Harness Web 中运行本机多智能体工单。Super-agent 负责分派和验收，LeanLink 负责精简回传，保留可查的消息原文、证据和模型用量。

「协作模式」默认按任务形态选路：纯文本分析、写作、核对或汇总任务直接在会话内用 `collab_delegate` 并行派分支并由协调者合并（不走工单，不逐份验收），兄弟子任务的结果由宿主合并成一条 `delegate_batch_results` 通知；只有需要文件交付、`artifactFiles/artifactChecks`、追加要求或用户明确要工单时才走 `llsa_start_ticket`。`groupChildResults` 是该合并通知的 opt-in 开关（`harness-bundle` 默认启用，管理器默认关闭）。

纯文本子 Agent 默认 `childReasoningEffort: off`：仍是同一个 `deepseek-flash` 模型（继承父路由），只是叶子推理档位是 Off，根协调者保持用户选择的推理档位（如 High）；`dsh-collab` 的 `childReasoningEffort` 留空时不覆盖子 Agent 原行为。

## 安装到专用 Web 配置

准备 **0.2.2 系列**的 **DeepSeek Harness CLI**（测试版本 `0.2.2-rc.1`）、**Node.js 24.11+**，并确保终端能找到 **pnpm**。插件接受该基线的任意预发布版本；基线不同会拒绝加载，而不是在未验证的宿主上运行。从 [GitHub Releases](https://github.com/TaoruiLiu19/DSH-LLSA/releases) 下载 `dsh-llsa-harness-bundle-<版本>.tgz`。

第一条命令会创建配置并打印配置内容，只需运行一次。如果已有名为 `llsa` 的配置，请将三条命令中的 `llsa` 都换成一个新名字，避免替换已有配置。

```sh
dsh --profile llsa --from-default-profile web --dump-config
dsh plugin --profile llsa add "<dsh-llsa-harness-bundle 归档的绝对路径>"
dsh --profile llsa --host "127.0.0.1" --port "3095" --no-open
```

实测一个新配置：安装约 **27 MB / 8 个包 / 9 秒**，启动后两个页面都能打开。

- **PowerShell 下数字参数加引号**，否则 `dsh.ps1` 会把它当整数转发并报 `--port must be a number`。
- **`pnpm peers check` 报 6 个 missing peer 是预期的**：`@deepseek-ai/*` 由宿主运行时提供，不装进配置。

1. 打开终端打印的 Harness 认证链接，后续使用同一浏览器和地址。
2. 在 Harness 模型设置中配置 DeepSeek 官方 API。新配置中的工单默认使用 DeepSeek Flash，提交工单会调用你配置的模型账号。
3. 打开 `http://127.0.0.1:3095/orchestrator/local`，把资料和任务一起粘贴进去。首次可试「把编号 `"007"` 转成 JSON，字段为 id，保留字符串和前导零」。
4. 打开 `http://127.0.0.1:3095/collab`，查看工单记录、保存的原文和模型用量。

这个插件支持文字答复和文件交付。在本机任务页选择「文件交付」，可以上传 UTF-8 资料或底稿，再从工单下载验收后的结果。执行额度不足时，工单提供草稿下载入口，也可由用户在原工作区继续执行。Web Collab 和 HUD 各有单独的安装指南。

要并行起草独立文件，先在工单声明输出路径，再通过 `collab_delegate_sections` 的 `outputs` 为每个子 Agent 分配一个不同的路径。子 Agent 在配置的并发上限内起草，宿主在批量验收后写入获准的草稿。通过 `collab_delegate` 派发的一般工作区写入默认串行。

用 `collab_accept_sections` 验收暂存稿，再编辑工作区文件。如果已经修改了文件，先用 `artifact_read` 读取当前版本，再以 `accepted: true` 调用 `collab_accept_sections`，在 `workspaceSha256` 中填入当前文件哈希，并说明保留这次修改的理由。被拒绝的声明产物也可以这样收口：自己把文件改好后带新的 `workspaceSha256` 与理由重新验收；文件与拒绝时一样会被拒绝，那种情况应当重做而不是收口。子 Agent 失败、压根没提交结果的那一格同理——你先用 `artifact_write` 把文件写出来，再带 `workspaceSha256` 收口；只有哈希、没有文件改动是过不去的。

多文件工单进行中，可以在本机任务页点「追加要求」，勾选这次要修改的文件。宿主会核对其余独立文件的验收记录和当前哈希，核对通过后为新版签发复用记录。全部留空时按整个工单重新核对。

在桌面端的协作模式中，可以重新打开发起任务的对话，要求「查看本对话的工单」。协调者会列出本功能启用后从该对话提交的工单，再读取所选工单的正式回执。旧工单仍可按 ID 查询。对独立的文本文件，明确写出文件名和结构要求（例如章节标题和字数上限），子 Agent 可在批量交稿前根据检查提示就地修一次。

## LeanLink 文本复核（DSH 端）

DSH 端也有 LeanLink 风格的双分支文本复核，由本插件直接调用 DSH 的模型运行时，不依赖 Codex App Server。协调者工具是 `collab_review_preview`、`collab_review_confirm`、`collab_review_resume_preview`、`collab_review_status`；等价的本地 HTTP 入口是 `/collab/api/reviews/preview`、`/confirm`、`/resume/preview` 与 `/status?workspace=&run=`。

- **先预览再付费**：`collab_review_preview` 不调用模型，返回 `solo` / `pair` 两条路线的 token 与费用估算、推荐路线、可复用分支和一张 ticket。`collab_review_confirm` 必须带 ticket 和等于预览 `plannedTurns` 的 `maxTurns`；过期、已用或复用的分支已变的 ticket 会被拒。相同输入已有回执时直接返回 `cached: true`。
- **结构化、增量、直拷字段**：任务可选 `structured: true`（每条分支返回 `{answer, check, exceptions}`，宿主校验后作为候选送主审）、`incremental: true`（主审材料省略未变且已验收的分支原文）和 `directKeys: ["L","R"]`（pair + structured 时把已验收分支结果原样并入最终 JSON 对象）。主审拒绝后 `deliverable: false`，不会交付 `final`。
- **复用与恢复**：未变分支按原文、共享规则、结构化选项和模型设置复用；主审拒绝后的同字节分支不会复用，`reuse: false` 可显式关闭缓存。`collab_review_resume_preview` 为不完整复核签发新 ticket，只列缺失的 reader 或主审：已完成且指纹一致的 reader 结果不重复调用，主审失败/无效 JSON 只补主审。模型失败和无效响应会留下 `review_call_failed` 事件；不自动重发已受理调用。
- **材料压缩与过载闸门**：同月长 CSV 表会用可逆的年月省略编码，主审材料里的跨分支重复规则可逆去重；回执记录 `table` / `deduplication` 的 `savedBytes`。明确 429/503/529 或过载信号触发冷却窗口（默认 60 秒，并发降为 1），preview/status 的 `pressure` 字段显示 `state/limit/retryAfterMs`；超过等待上限时 confirm 返回 `REVIEW_BUSY`。额度用尽、登录失败和业务拒绝不触发该闸门。
- **费用与配置**：估算优先使用 `DSH_LLSA_USAGE_PRICES`（或 `usagePriceFile`）中与当前模型匹配的费率；未配置时，`deepseek-official/deepseek-flash` 等已知模型使用本机 usage plugin 同款人民币峰谷表（工作日 09:00–12:00、14:00–18:00 为峰价，2026-08-23 起周末全天空闲价；空闲 0.05/1.5/4.5、高峰 0.1/3/9 元每百万 token，分别对应 cacheHit/cacheMiss/output）。调用按**开始时刻**锁定价窗；无匹配费率才明确标 `unpriced`，不编造金额。输出预估按同模型/同 reasoning 的 workspace 历史优先、其次全局中位数；还会按缓存读取比例折算输入，并把历史失败率和 pair 被拒率折算成预期尝试次数（封顶 4 次）计入 `estimated.penalty`，`estimated.cost.amount` 是含惩罚的预期费用、`rawAmount` 是未折惩罚的原始估价。未显式设置复核模型时跟随 DSH 当前默认模型与推理档位；可用 `DSH_LLSA_REVIEW_PROVIDER`、`DSH_LLSA_REVIEW_MODEL`、`DSH_LLSA_REVIEW_REASONING_EFFORT`、`DSH_LLSA_REVIEW_MAX_OUTPUT_TOKENS`、`DSH_LLSA_REVIEW_MAX_RUN_TOKENS`（0 表示继承全局运行预算）覆盖。高推理档位写长正文建议把输出上限设为 16384。复核调用绑定到 DSH 协作会话并计入 `usage_calls`/运行预算；中途开始但无完成记录的调用会在恢复预览里标 `previousUsageUnknown`，显式传 `acceptUnknown: true` 才允许重试。
- **接进工单与本地任务**：`collab_delegate_sections`（章节和 `outputs` 声明产物两种形式）可带可选 `review: {mode, structured, incremental, directKeys, reuse, acceptUnknown}`。勾选后，每个子任务提交时宿主会自动 preview（不调模型）→ 按推荐路线 confirm → 在结果送达协调者之前把 `review` 摘要（state/receiptId/deliverable/final）附到 work item 和批次结果上；`collab_accept` / `collab_accept_sections` 只允许接受 `reviewed` 的结果，被拒或复核失败的结果必须交回重做。绑定按 section/产物路径稳定映射到复核 workspace/run；重试不传 `review` 会继承上次绑定，输入版本或要求变化后未变的已验收分支/完整回执直接复用，只补变化分支。崩溃后残留的 pending 复核在重启时标成 `REVIEW_INTERRUPTED` 并阻止接受。`POST /collab/api/local/tasks`（`LocalWorkspace.startTask`）也接受 `review`：任务最终答案保存后过同一套复核，只有 `reviewed` 才把本地任务标成 `completed`，被拒/失败分别标 `needs_attention` 与 `REVIEW_REJECTED` / `REVIEW_FAILED`。

这些工具只对根协调者开放，不下发给子 Agent。已用本地「三端 AI 教程制作」Day 1 草稿在隔离 DSH 实例上做过真实模型费用测试，记录见 `E:\DSH-LLSA\experiments\三端AI教程制作-费用测试-2026-12-16\README.md`；教程长文在 reasoning=high 时 4096 输出上限会出现空响应，需 16384。

## 调整上限

四个上限都能用环境变量覆盖，改完重启生效：

| 环境变量 | 默认 | 作用 |
|---|---:|---|
| `DSH_LLSA_MAX_OUTPUT_TOKENS` | 16384 | 单个子 Agent 的输出上限，同时是费用估算的预留值（高 reasoning 教程长文需要；仅上限，不强制输出） |
| `DSH_LLSA_MAX_RUN_TOKENS` | 20000000 | 单个工单累计 token 上限 |
| `DSH_LLSA_COORDINATOR_MAX_OUTPUT_TOKENS` | 16384 | 工单协调者的输出上限 |
| `DSH_LLSA_WORKER_MAX_OUTPUT_TOKENS` | 8192 | 工作项会话的输出上限 |

四个注意点：

- 调到**超过模型自身输出上限**不会让答复变长，只会让请求报错。先小步调，观察一次再继续。
- 多文档任务不要指望协调者一口气写完：让每个分支各写一份文件，协调者只写总览，单次调用自然就短了。
- 子 Agent 走你配置的模型账号计费，受 DSH_LLSA_MAX_RUN_TOKENS 约束。不想让插件分派时，把 allowPaidManagedChildren 改回 false。
- **不要用 profile 覆盖单键**：在 ~/.dsh/profiles/<名字>/cordis.patch.yml 里写 `- id: llsa` + config 是整体替换而不是合并，只写一个键会把其余键（包括允许分派）一起冲掉，退回默认值。改上限请用上面的环境变量。

## 已知限制：协作模式会话继承 profile 注册的工具

协作模式是普通会话加了一份预设，它看得见的工具就是整个 profile 注册的工具，其中包含 profile 挂载的 MCP 服务注册的全部工具。这些定义会出现在该会话的每一次请求里。

在一台挂了 REA 逆向分析 MCP 的机器上实测（0.4.2）：

| 会话 | 工具数 | 构成 |
|---|---:|---|
| 协作模式 | 288 | 255 个 MCP（`mcp__rea__*`）+ 9 个 TTS + 8 个协作 + 16 个核心 |
| 工单 worker | 303 | 255 个 MCP（`mcp__rea__*`）+ 48 个自有工具 |

也就是说约 87% 的定义来自单个 MCP 服务。工单的上下文占用、费用和运行预算主要由这个 profile 挂了多少 MCP 决定，而不由插件决定。

插件侧的 `tools.restrict()` 遮不住这些工具：它只作用于全局工具、且要逐名点名，在预设作用域下不稳定（实测 337 个全局工具已 deny，请求仍带 288 个），这段逻辑已移除。正确的开关在配置层——在**声明该 MCP 的那一层**把条目设成 `disabled: true`：

```yaml
- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      disabled: true
      config: ...
```

按上面的构成推算，关掉它之后这台机器的工具数会降到 33（协作模式）和 48（worker）。

两处容易踩空：

- **必须在声明它的那一层改。** 在 `~/.dsh/profiles/<名字>/cordis.patch.yml` 里写 `- id: rea-mcp` + `disabled: true` 不生效，日志只会多一行 `patch: entry "rea-mcp" not found`。凡是「profile 层去改全局层条目」的写法都有这个现象。
- **不要靠界面判断生效与否。** 解压 `%USERPROFILE%\.dsh\sessions\<工作区>\session-<id>\session.v4.jsonl.zstd`，数 `request/header` 事件里的 `data.header.tools.length`，那是模型实际收到的清单。

## 停止或卸载

按 **Ctrl+C** 停止 Harness。清除 Harness 地址的浏览器站点数据可退出当前浏览器会话。卸载时先停止 Harness，再运行 `dsh plugin --profile llsa remove @dsh-llsa/harness-bundle`。协作记录存放在该配置的 `dsh-llsa` 目录，需要留存时可复制备份。

[MIT 许可证](https://github.com/TaoruiLiu19/DSH-LLSA/blob/main/LICENSE) · [上游版权说明](https://github.com/TaoruiLiu19/DSH-LLSA/blob/main/NOTICE)
