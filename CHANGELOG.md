## 未发布 — 不换模型：纯文本子 Agent 用同款 flash 降到 Off 推理档位

- **约束更正**：DSH 端可用的 DeepSeek 模型只有两档，实验已选较便宜的 `deepseek-flash`；不能再靠“换更便宜模型”。剩下的同模型杠杆是把叶子子任务的推理档位降下来（界面可选 Off/Low/High/Max）。
- **新增 `childReasoningEffort` 配置**（`createDshBackend` / `dsh-collab` Config，默认空串=不覆盖）：仅对 `paid` 托管子 Agent 生效，在保持继承父会话的 provider/model **完全不变**的前提下，把 `agentOptions.reasoningEffort` 设为配置值；不配置时行为/测试与原来一致（仍继承父路由，只加 maxTokens）。`harness-bundle` 的 `llsa` 配置设为 `childReasoningEffort: off`，根协调者仍是 UI 选择的 flash **High**。没有切换模型、没有改价格表。新增 `test/child-reasoning-effort.test.js` 两条：Off 只出现在 `agentOptions.reasoningEffort`，不出现 provider/model；未配置时不产生该键。
- **真实重测（LLSA 端 3 次，原生基线沿用 14.43s / 143,924 token / ¥0.10936，不重跑）**：
  - 墙钟 **13.883 / 12.175 / 12.345 s，均值 12.80s**（原生 14.43s，**快 11.3%**）；去等待活跃时间均值 **12.06s**（原生 14.13s，快 14.6%）；
  - 总 token **126,568 / 105,105 / 104,921，均值 112,198**（原生 143,924，**−22.0%**）；未命中输入均值 **8,368**（−37.5%）、缓存命中 **99,328**（−20.0%）、输出 **4,502**（−28.6%）；
  - 模型调用 **7 / 7 / 8** 次（均值 7.33；正常为根 3 + 子 Agent 各 1，off-1 多 1 次 `collab_status`），原生均值 12（−38.9%）；缓存命中率均值 **92.2%**；
  - 按峰价估费 **¥0.08457 / 0.07075 / 0.07134，均值 ¥0.07555**（原生 ¥0.10936，**−30.9%**）；
  - 质量：3 次全部 **25/25**；子 Agent 会话 `subagent/descriptor` 核对为 `agentProvider=deepseek-official, agentModel=deepseek-flash, agentReasoningEffort=off`，根 `request/header` 仍为 flash High。LLSA 每轮总输出 token 从改前均值 7.3K 降到 4.5K，单子调用时长从 2.4–5.5s 降到 0.9–1.4s。
  - 其中 `llsa-direct-off-1` 仍被根多调了一次 `collab_status`，多出一轮重复最终答复（8 次调用、13.88s），已计入均值；另外两次 7 次调用、12.2–12.3s。相对旧 LLSA（46.89s / 522.8K / ¥0.4057）：墙钟 −72.7%、token −78.5%、估费 −81.4%。
- **验证**：`packages/dsh-collab` typecheck、`free-worker-route/local-child-model/child-reasoning-effort/group-child-results` 共 11 条通过；`scripts/build-local.mjs`、`npm run pack:release` 已重新构建。实验报告 `experiments/multiagent-bench-20261216/REPORT-FINAL.md`。

## 未发布 — 协作模式短任务直连：去掉 ticket worker / 内部 orchestrator 双层开销

- **痛点数据**（`experiments/multiagent-bench-20261216`，同题同模型 High、固定 4 个子 Agent、DSH 原生对照）：旧 `协作模式` 走 `llsa_start_ticket → Superagent worker → collab_delegate → 验收 → 内部 orchestrator`，端到端 46.9s、总 token 522.8K、约为原生（14.4s / 143.9K）的 3.25×/3.63×。其中真正的 4 个子 Agent 均值 75.8K，反而比原生 4 个子 Agent 的 87.0K 少；贵在 ticket worker（均值 212.9K）和内部 orchestrator（185.6K）两层，合计占 LLSA token 的 76.2%，还额外多出约 10–15s 串行尾和 25–28s worker 调用时长。
- **协作模式新增纯文本直连路径**：`llsa-multi` 预设改为先按任务形态选路——纯文本分析/写作/核对/汇总直接用 `collab_delegate` 并行派独立分支、子结果由宿主送达后由根协调者合并回复；只有需要读写文件、`artifactFiles/artifactChecks`、追加要求或用户明确要工单时才 `llsa_start_ticket`。纯文本分支不再要求逐份 `collab_accept`（需要审计记录或用户要求时才调用），不再轮询 `collab_status`；子任务 objective 已内联材料时明确不要传 `evidenceScope:"assigned"`/`inputRefs`，也不要让子 Agent 调文件/shell/网络工具。同步修正 `collab_delegate` 的 `evidenceScope` 模型可见描述：旧文案鼓励独立分支用 `assigned`，但内联材料没有 artifact ref，会先浪费一整轮 4 个无效调用（旧直连试验额外 ~3.1K output/8s）。
- **子结果合并通知 `groupChildResults`（opt-in，默认 false）**：`CollaborationManager` 新增配置；开启后普通 `collab_delegate` 的兄弟子任务不再各自唤醒父会话——同 parent 下还有运行中/等复核的兄弟时先缓存，全部 settle 后发一条 `delegate_batch_results`（含 `workItemId`/`eventId`/`result`，每个结果 >4096 字节时退回 `readThrough:collab_history`）。仍可按原 `workItemId` 逐份 `collab_accept`，但不强制；`sectionDispatch`/`artifactDispatch` 的既有分组路径不变。`harness-bundle` 的 `llsa` 配置开启 `groupChildResults: true`。修复 `#send` 在无 `batchReceipt.inputVersion` 时写入 `sectionBatchInputVersion: undefined` 导致 store JSON 校验失败的问题。新增 `test/group-child-results.test.js`（分组单次唤醒+精确验收；默认关闭仍逐个通知）。
- **修复后真实重测（LLSA 端 4 次；原生基线不重跑，沿用原两次均值 14.43s / 143,924 token / ¥0.1094）**：LLSA 直连+分组、不强制验收后 4 次（`runs/llsa-direct-fast-1..4`）墙钟 21.567/13.222/16.965/14.213s（均值 **16.49s**，仍比原生慢 2.06s≈14%）；去等待活跃时间均值 15.85s；总 token 110,220/106,439/108,919/106,619（均值 **108,049**，比原生 **−24.9%**）；未命中输入 11,467（−14.4%）、缓存命中 89,280（−28.1%）、输出 7,303（+15.8%）；调用 7 次/轮（原生均值 12）。按峰价估费均值 **¥0.1091**，与原生 ¥0.1094 基本持平（单次 0.086–0.155，随缓存冷热和输出长度波动）。质量：3/4 次严格 25/25，fast-4 为 24/25（把“会话写入风暴”意译为“会话写入请求量骤增”，语义正确）。相对旧 LLSA：墙钟 −64.8%、总 token −79.3%、估费 −73.1%。仍未解决的痛点：仍慢约 14%，成本未稳定低于原生，输出 token 反而+16%。
- **验证**：`packages/dsh-collab npm run typecheck`、`node --test --test-isolation=none test/group-child-results.test.js` 通过；全量测试见本轮记录（`task-reuse-csv` Windows 沙箱 ENOTEMPTY 为既有环境失败）。`scripts/build-local.mjs`、`npm run pack:release` 重新构建。

## 未发布 — 复核接进工单/本地任务：真实峰谷费率、历史校准与验收闸门

- **工单复核绑定**：`collab_delegate_sections`（章节与 `outputs` 声明产物）新增可选 `review: {mode, structured, incremental, directKeys, reuse, acceptUnknown}`，配置随 work item 持久化。子任务提交后、批次结果送达前，宿主自动 `preview`（零模型调用、离线估价）→ 按 `recommendedMode`（或显式选择的 solo/pair）`confirm`，把 `review: {state, mode, workspace, run, receiptId, deliverable, final?}` 附在 work item、`workStatus` 和 `#childResult`/批次消息上；完整结果与 usage/cost 落复核 run 与 `work_review_result` 事件。`collab_accept` / `collab_accept_sections` 只接受 `reviewed` 的绑定项：被拒 → `REVIEW_REJECTED`，复核失败 → `REVIEW_FAILED`，复核中 → `REVIEW_PENDING`；只有接受被拦，驳回/重做不受影响。被拒的复核回执不含 `final`。
- **追加要求与重试只补变化分支**：work item 的复核槽位由 `runId + section selector/title`（或产物 path）稳定映射到 review workspace/run。重试不传 `review` 会继承上一项绑定；同输入版本下 `retries` 的失败/已拒绝项现在会重新派发（原先同 objective 会被 `reused` 吞掉）。要求变化但 section 原文与已提交候选都不变时复用已验收 L/R 分支（仅主审 1 次），完整任务（含 objective/rules）相同则直接命中缓存回执（0 次）；单分支变化只重跑该分支 reader + 主审。`structured`/`directKeys` 原样进入 work-item 复核任务。
- **本地任务复核**：`POST /collab/api/local/tasks` / `LocalWorkspace.startTask` 接受可选 `review`（同一套 normalize 规则，`inputHash` 包含复核配置）。任务最终答案保存后自动走预览→确认；`reviewed` 才保持 `completed`，被拒或失败置 `needs_attention`，错误码 `REVIEW_REJECTED` / `REVIEW_FAILED`；`job.review` 与 `local_task_review` 事件记录回执。未请求 `review` 的本地任务行为不变。
- **崩溃安全**：进程在子任务提交后、复核结果落库前退出，重启时把残留的 `pending` 复核标为 `failed`（`REVIEW_INTERRUPTED`）并阻止接受，协调者可驳回后重试；`acceptUnknown` 只按调用方显式设置传入 confirm。
- **真实费率源**：新增 `src/review/pricing.js`：未配置 `DSH_LLSA_USAGE_PRICES`/`usagePriceFile` 时，`deepseek-official`/`deepseek` 的已知模型使用本机 dsh-usage-plugin 同款人民币峰谷表（`deepseek-v4-flash`：空闲 0.05/1.5/4.5、高峰 0.1/3/9 元每百万 cacheHit/cacheMiss/output；工作日北京时间 09:00–12:00、14:00–18:00 为高峰，2026-08-23 起周末全天按空闲价，2026-08-17 前无该价表）。显式 price catalog 优先；未知 provider/model 或日期仍 `unpriced`。`ReviewPriceCatalog` 同时供请求计费 `captureUsagePricing` 与复核回执使用。调用按**开始时刻**锁定价窗（跨峰谷边界不变价），回执 `cost.window` 记录峰/谷。cacheWrite 按 cacheMiss 保守计入并在代码注明来源表未单列。
- **路由估算校准**：`#outputEstimate` 优先同 workspace 的已完成样本（同 provider/model/reasoning），其次全局，再回退原默认值，返回 scope/samples；新增 `#cacheRatio` 按历史 cacheRead 占 input 比例折算输入费用；新增失败率与 pair 拒收率惩罚：`estimated.penalty` 记录 `failureRate`、`expectedAttempts`（1/(1-min(率,0.75))，最多 4 次）、pair rejection 率和接受分支后的重跑倍数；`estimated.cost.amount/knownAmount` 为含惩罚预期费用并新增 `rawAmount`，`expectedTotalTokens` 用于无价格时的比较。冷启动 auto 仍只推荐 solo，已有可复用已验收分支/缓存回执时才比较 pair。
- **验证**：新增 `test/work-review.test.js`（6 条：auto 预览→确认→交付→接受、pair+structured+directKeys 与只补变化分支/缓存命中、被拒复核不可接受且改正后可交付、复核失败 fail-closed 可重试、本地任务复核成功/被拒、重启后 pending 复核 fail-closed）与 `test/review-pricing.test.js`（6 条：峰谷窗口/周末/生效日、catalog 优先级、CNY 估价与峰谷倍率、跨窗口调用按开始时刻计价、失败率/cache/拒收惩罚、workspace 优先与 reasoning 隔离）。协作包全量 `node --test --test-isolation=none test/*.test.js`：279 项中 270 通过、8 skip、1 项仍是已知的 `task-reuse-csv` Windows 沙箱 junction 清理 ENOTEMPTY；typecheck 通过。未重跑真实模型付费回归（隔离 profile 凭据已删）。

## 未发布 — DSH 端补齐 LeanLink 文本复核：预估选路、结构化/增量、分支复用与恢复票据

- **先预估、再确认，不用先付模型费**：新增 `collab_review_preview`（HTTP `POST /collab/api/reviews/preview`），离线给出 solo 与 pair 两条路线的 token/费用估算、推荐路线、可复用分支、预计调用次数与有效期内的 ticket；`collab_review_confirm`（`POST /collab/api/reviews/confirm`）消费 ticket 才调用模型。`maxTurns` 必须等于预览的 `plannedTurns`，过期、已消费或被改动复用的 ticket 直接拒绝；相同输入已有回执时返回 `cached: true`，不再次调用。费用按 `DSH_LLSA_USAGE_PRICES`/工单费率表的匹配费率估算，无匹配费率时明确为 `unpriced`，不伪造金额。模型默认 `deepseek-official/deepseek-flash`、`off`，可用 `DSH_LLSA_REVIEW_PROVIDER` / `DSH_LLSA_REVIEW_MODEL` / `DSH_LLSA_REVIEW_REASONING_EFFORT` / `DSH_LLSA_REVIEW_MAX_OUTPUT_TOKENS` 覆盖。
- **双分支复核与结构化分审**：`pair` 路线独立调用两条 reader（可并行，可 `serial: true`），主审逐分支给出 `accepted`/`rejected`、理由和拒绝时的原文引用；拒绝后 `deliverable: false` 且不交付 `final`。`structured: true` 要求每条分支返回 `{answer, check, exceptions}` 并由宿主校验、按候选协议送给主审；`directKeys: ["L","R"]` 只在 pair + structured 下生效，把已验收的分支结果原样并入最终 JSON 对象，失败时不降级伪造。
- **增量主审与未变分支复用**：分支按原文、共享规则、结构化选项、模型/推理强度/输出上限做指纹。新修订只派发变更的分支；`incremental: true` 且已验收分支未变时，主审材料省略可复用的分支原文并记录 `aggregation.mode/omitted/fullBytes/sentBytes`。复用只认最新决定为 `accepted` 的分支：主审拒绝后的同字节分支不会被静默复用；`reuse: false` 可显式禁用缓存复用。每次确认的回执保存本次 `calls` 的用量与费用、以及复用来源。
- **恢复补审只补缺的步骤**：新增 `collab_review_resume_preview`（`POST /collab/api/reviews/resume/preview`）与 `collab_review_status`（`GET /collab/api/reviews/status?workspace=&run=`）。每条模型调用先记 `review_call_started`，成功记 `review_call_completed`，失败/无效响应记 `review_call_failed`；已完成 reader 结果在原文指纹一致时可复用，reader 失败只补缺失 reader+主审，主审失败或返回无效 JSON 只补主审。每张 ticket 只能用一次，恢复必须重新预览，不自动重发已受理的调用。
- **表格/重复材料按字节可逆压缩**：reader 的来源与主审的双分支材料对末尾同月长 CSV 使用 lossless 年月省略编码，主审材料对跨分支重复规则做可逆去重；回执记录 `table` 与 `deduplication` 的 `savedBytes`。原始输入、原文引用与回执不会被改写。
- **过载降并发**：明确 429/503/529、限流或过载信号触发 ReviewPressure 冷却窗口（默认 60 秒，期间并发上限降为 1）；preview/status 返回 `pressure.state/limit/retryAfterMs`，confirm 在冷却期内等待，超过等待上限返回 `REVIEW_BUSY`。额度用尽、登录失败和业务拒绝不触发该闸门，且它不与工单的 token/金额预算混为一谈。
- **工具与权限**：四个复核工具只提供给根协调者，不下发给托管子 Agent；也可通过 `/collab/api/reviews/*` 的本地 HTTP 入口调用（仍要求同源 POST 与 Harness 认证）。这是 DSH 自己的实现：模型调用走 DSH `ctx.llm.stream`，回执写入协作事件库，不使用 Codex App Server/MCP。
- **验证**：新增 `review-workspace.test.js` 覆盖离线预览与路由估价、ticket 过期/复用/次数限制、结构化直拷字段、增量主审、单分支复用、拒绝分支不重用、reader 失败/主审失败恢复、缺省价格显式 unpriced、CSV 压缩与去重可逆性、压力闸门与工具可见性；HTTP 路由测试覆盖 preview/confirm/resume/status。当前只做离线工程测试并重建 `dist`，尚未做真实模型费用实测；该实测按约定留到最后。
- **账务、默认模型与崩溃安全补课**：复核调用现在绑定 `review-session-<runId>` 到 `CollaborationManager` 并设置该 run 的 token/输出上限，因此进入 `usage_calls`/requests 和金额/Token 预算；未显式配置复核模型时读取 DSH `agentDefaultModel.currentSelection()`，随宿主默认模型与推理档位。新增 `reviewMaxRunTokens`/`DSH_LLSA_REVIEW_MAX_RUN_TOKENS`。模型流在 `review_call_started` 后异常退出且没有完成/失败记录时，preview/status 标 `previousUsageUnknown` 与 `unknownSteps`；confirm 默认拒绝（`UNKNOWN_USAGE_UNCONFIRMED`），必须显式 `acceptUnknown:true` 才记 `review_call_abandoned` 并重试。自动路由改为在价格可用时按估算费用、否则按估算总 token 比较，不再让调用次数压倒输出成本。新增对应离线测试。
- **真实费用测试（本地三端 AI 教程制作 Day 1）**：隔离 DSH 实例 + 重建 bundle，`deepseek-official/deepseek-flash` reasoning `high`，以 `experiments/实验一/day1.md`、`experiments/实验三/day1.md` 为左右来源。`day1-full-2`：auto→solo 1 次调用可交付，188 uncached + 1920 cache read + 11157 output，约 ¥0.050585（按本机 dsh-usage-plugin 空闲价）；显式 pair 3 次均 rejected，约 ¥0.073646。`day1-gen-1`：auto→solo 1 次可交付，约 ¥0.037664；pair 3 次 rejected，约 ¥0.029069（实际输出比估算少很多，费用反而低于 solo）。此前 4096 输出上限在 high 推理下出现 `EMPTY_MODEL_RESPONSE`；改为 16384 后成功。详细结果与发现的估算偏差见 `E:\DSH-LLSA\experiments\三端AI教程制作-费用测试-2026-12-16\README.md`。
- **默认输出上限按实测调到 16384**：高 reasoning 档位做教程长文时 4096 只产出 reasoning、没有可见正文，调用照常计费却没有可交付内容。`maxOutputTokens`、`reviewMaxOutputTokens` 以及 harness bundle / launcher 的默认值统一提高到 16384（`DSH_LLSA_MAX_OUTPUT_TOKENS` / `DSH_LLSA_REVIEW_MAX_OUTPUT_TOKENS` 可覆盖），它只是上限、不强制写满；`review_call_failed` 也保留 provider 上报的 usage 与 finish，失败调用不再漏记费用。验证：review 测试 15 条、与 HTTP 合计 30 条通过。
- **自动路由冷启动默认选 solo**：真实教程测试里 pair 冷启动 3 次调用、两轮都被主审拒收，且输出预测误差大；因此无已验收可复用分支时 `auto` 只推荐一次调用的 solo，有已验收可复用分支或已有完整缓存回执时才允许按估算成本推荐 pair。显式传 `mode: "pair"` 仍可冷启动双审。


## 未发布 — 打回过的子任务可以收口，不再锁死工单

- 协调者打回一个产出后，work item 永久停在 `rejected`，而就绪闸门把「不是 `succeeded`」一律当成未解决，于是只要拒绝过一次，`ready` 就永远提交不了。补救文案提示的 `retryOf` 又与声明产物的实际派工形状对不上：`collab_delegate` 要求 `sectionDispatch`、`outputs` 少了 `retryOf` 就回「already has an owner」，三条错误互相指向，协调者只能报 `blocked`（工单 `b44bf0882562ee6aff9c25268b0ffb2c`）。
- `collab_accept_sections` 现在可以直接收口一个 `rejected` 的声明产物：带上协调者自己修好后的 `workspaceSha256` 与 `reason`，该 item 置为 `succeeded`，事件里保留原拒绝原因、拒绝时的文件 revision、新 hash 与 actor。hash 与当前文件不一致会被拒；文件与拒绝时一模一样也会被拒——那说明没有修正，应当重做。`cancelled` 仍不可由协调者批准。
- 同一条通道也覆盖 `failed`：子 Agent 没提交结果时该槽位没有可验收的产出，但协调者常常自己把文件写了。落盘失败时会记下当时的文件 revision（`failedWorkspaceArtifact`），协调者补写后可带 `workspaceSha256` 收口，事件记 `previousState=failed`、失败原因（`missing_final_result` 或诊断原文）、失败时 revision 与新 hash；提交失败时留下的同一份字节、或工作区里没有的 hash，都会被拒。没有 hash 的批准在 `failed` / `rejected` 上一律不成立（`APPROVAL_SHA_REQUIRED`）。
- 就绪闸门与 `local-workspace.js` 对齐：当前输入下已拒绝的 item 不再计入未解决；被输入变更作废的 `rejected` 仍然要按 `retryOf` 重做。声明产物的存在性校验没有放开，ready 仍要经过宿主的 `artifact_check` / `submit_for_review`。
- 三处误导性文案（section retry 收到声明产物、artifact retry 形状不对、输出已有 owner）现在都直接给出可照抄的 `collab_delegate_sections({input, outputs:[{path, retryOf}]})`；`workStatus` 对 rejected / failed 产物同时给出「重做」与「收口」两条路，worker 提示词与组合包 README（中英）也补上这条收口通道。
- 验证：两个包 typecheck 通过；协作包测试 234 条全通过（本次在 danger-full-access 下运行，`task-reuse-csv` 的 junction 用例也过了；沙箱模式下那条仍会失败），新增 5 条用例覆盖「拒绝后 ready 不再阻塞」「被输入变更作废的拒绝仍要重做」「rejected / failed 无 hash 失败」「hash 未变失败」「hash 不符失败」「failed 失败原因留痕」「收口成功且父子事件齐全」；superagent 包测试 199 条全通过（同一环境说明，junction 断言在沙箱模式下会失败）。`node scripts/build-local.mjs` 重新构建通过。
- 真机验收（desktop profile：重新打包 → 组合包 remove→install，安装后的 `lib/collab.js` 与 tgz 内文件 sha256 一致）三轮：
  - 工单 `d10f66d243b6b99401b36e6e54469f2f`（8 文件，真实打回）：day7 首轮只交「目标/要点」草稿，`accepted:false` 打回；协调者 `artifact_write` 补写后以 `workspaceSha256` 收口（`takeover.previousState=rejected`，拒绝事件作为父事件），8 项 `succeeded`，`ended/completed`，`deliveryStatus: sent`，19 次调用、零重试。
  - 工单 `d95fd04066e2d62d938fb163d462cc35`（8 文件，子 Agent 未提交）：day7 子 Agent `stop=completed final=no` → `failed`；协调者补写后收口（`takeover.previousState=failed`），8 项 `succeeded`，`ended/completed`，`deliveryStatus: sent`。这一轮跑在失败原因字段修正前的构建上，`priorReason` 记的是 `completed`。
  - 工单 `d78055f02b5982b6793964817cf9f630`（1 文件，换新构建复验字段）：`takeover.priorReason=missing_final_result`，`priorWorkspaceSha256=null`，`workspaceSha256=7ac3cced…`，`ended/completed`，`deliveryStatus: sent`。
- 仍待观察：work item 是 `cancelled`（被中断）时还没有收口路径，只有 `retryOf` 重派；本单不改，避免把「中断」也当成可批准的产出。
## 未发布 — 普通会话保留原生 subagent 工具

- 实验二在本 profile 里跑不成原生臂：普通会话被绑定到 `run-<sessionId>`，`canUseTool` 对每一次 `subagent` / `send_message` 都回 `Use collab_delegate/collab_send so results are recorded and compacted.`。工单 `faa8a4da` 里 7 次原生 `subagent` 全部这样失败，于是那一臂悄悄退化成第二次协作跑（`collab_delegate` ×8、`collab_accept` ×7），4 分 23 秒这个数不可比。
- 这条记录规则现在只作用于插件**调度**的 run：托管子 Agent、`super-` run、Superagent 工单。普通会话保留 Harness 自己的 `subagent` / `send_message`。
- 验证：协作包测试 215/215（新增一条同时断言两侧的用例），已重新构建、打包、安装。
# Changelog

## 未发布 — 按文件拆分的工单可以并行写

- 工单 `7ff46efe` 把 7 天的子 Agent 在 0.5 秒内全部规划好，然后**一个接一个**跑完：每个子 Agent 的首个请求时间正好接在上一个的最后事件之后（16:24:08–16:24:40、16:24:41–16:25:12…），四分钟的串行尾巴本来两波就能写完。
- 卡点不是 `maxActiveChildren`，是两处「写者互斥」：派发时只要还有 implementer/tester 活着就不启动新的；写工具也会回 `A managed writer owns this workspace; wait for it to settle.`。两条都假定子 Agent 会改同一批文件。
- 新增 `parallelWriters`（默认 `false`）同时放开这两处；组合包打开它并把 `maxActiveChildren` 提到 4，7 个子 Agent 两波写完。子 Agent 共用文件的部署保持原来的单写者默认。
- 验证：协作包测试 214/214（既有的单写者用例未改，另加一条并行用例），已重新构建、打包、安装，运行的 profile 无配置报错。
## 未发布 — 工单可以指定输出目录

- 工单一直在执行器的共享目录里跑，所以从 `experiments\实验三` 这样的对话里提交任务，那个文件夹始终是空的，产物要去 `delivered\<ticketId>\` 里翻。`llsa_start_ticket` 现在接受绝对路径 `directory`，本地提交把它记在 trigger 上，`ticketExecution` 优先用它；协作模式的 persona 会把当前工作目录传进去。
- 同一处一并处理的两个后果：相对路径直接拒绝（不拿宿主进程的 cwd 去猜）；开工前的残留清理只在共享根目录执行，否则会把用户自己文件夹里的文件搬走；指定了目录的工单收尾时也不再归档，因为文件已经在它该在的地方。
- 验证：typecheck 通过，包内测试 171/171（新增 4 条），已重新构建、打包、安装。工单 `7ff46efe` 的 8 个交付物已手工复制到 `experiments\实验三`。
## 未发布 — 记录表的 agent 数与 token 从状态工具直接读

- 记录表要的「子 Agent 数」和 token 总数不在工单库里，在旁边的协作库 `dsh-llsa\collab\collaboration.sqlite`。`llsa_ticket_status` 现在只读打开它，把该工单 run 里的 agent 数、work item 数、调用次数和 token 汇总一起返回，不用再去 `/collab`（那里的 `usage.json` 还回 401）。
- 本机实测：`84a6939` 用了 9 个 agent / 7 个子 Agent / 102 次调用（输入 3,641,738、输出 35,815、缓存 97.8%）；`d827847e` 是 1 / 0 / 10，和它会话里「没写过文件」的判断一致。
- 协作库把每次调用的 `cost` 记成 `null`、`currency` 记成 `unspecified`，所以记录表的「费用」这一格取不到，得用用量面板的计价。
## 未发布 — 开工前先清走上一轮的残留文件

- 工单 `d827847e` 打开共享目录，看见上一轮留下的 8 个文档，就直接报「已交付 8 个 Markdown 文件…预计 100/100」——它的会话里只有 8 次 `read`、5 次 `pwsh`、1 次 `orchestrator_report`，`write` / `edit` / `collab_delegate` 一次都没调。只在收尾时归档不够：目录在**开工时**也必须是空的。
- 现在启动路径会在暂存上传文件、唤醒 worker 之前，把共享目录里剩余的内容归档到 `delivered\_leftover\<时间戳>\`，且仅当没有别的工单正在该目录里干活。`stageWorkspace` 排在其后，所以任务自带的上传文件不会被误清。
- 验证：typecheck 通过，包内测试 165/165（文件策略放宽后那条 junction 也通过），已重新构建、打包、安装。
## 未发布 — 工单状态能在对话里读到，共享目录能真正清空

- **共享目录清不空**：归档守卫把「工单没结束」当成「还在写」，而三张早先失败的工单（`fa94249`、`c178ca8e`、`d5c66339`）永远不会结束，于是每轮都跳过归档。现在只有「最新 assignment 正在跑且没有终态报告」的工单才算占用目录。
- **协调者看不到自己的工单**：`collab_status` 带上 ticketId 只会回 `This session cannot view that ticket.`，模型只能答「查不到，去 /collab」。新增 `llsa_ticket_status`，直接读工单库，返回是否结束、worker 报告摘要和已交付文件——结果可以直接回复在对话里，桌面端用户不用再开网页。
- **子 Agent 一律不能写**：`evidenceScope=assigned` 是只读证据契约（`manager.canUseTool` 对它拒绝一切非 `collab_` 工具，且有用例断言），而 worker 用它去分派「按天写文件」的分支，7 个子 Agent 全部回报「无法写入」。这是 dsh-collab 的有意设计，改的是提示词：需要写文件的分支不要用 assigned，用工单默认作用域。
- 两条 persona 也改掉了「提示用户去 /collab 查看」的说法。
## 未发布 — 工单收尾把共享目录归档成交付物

- 共享工作区下所有工单写同一个目录，新一轮会在上一轮的稿子上继续改（`d5c66339` 那次就打开了 14:55 留下的 `plan.md` 改稿）。直接清空又会删掉唯一一份交付物——那张工单的 `local_workspace_staging` 是 0 行，文件只在磁盘上。
- 改成**搬走**：工单结束时一个 `deliver` effect 把共享目录里的内容整体移进 `<stateDir>\delivered\<ticketId>\`，并写 `manifest.json` 记录每个文件的相对路径与字节数。共享目录因此变空，交付物不丢、可按工单追溯。
- 归档是幂等的：源目录空了就什么都不做；重试会补完剩下的文件并合并 manifest；同名文件不覆盖，后到的加数字后缀。部署若按工单隔离目录、或另一个工单仍在该目录里写，则整段跳过。
- 验证：typecheck 通过，新增 5 条归档测试，包内测试 161/162 通过（剩下那条仍是沙箱里的 junction 断言）。
## 未发布 — 归档会话与被延迟的 ready 不再卡死工单

- 工单 `d5c66339` 的实测：worker 在 15:20:10 报 ready、八个文件全部写出，工单到 15:40 仍是 `running`。两个独立原因：
  - `deferReadyCompletion` 在协作桥挂上生命周期适配器时也会延迟，而这里一直挂着，所以把 `requireCollaboration` 改成 `false` 实际没起作用——每份 ready 都在等一个不会到来的验收。现在只有部署自己的 `requireCollaboration` 才会延迟。
  - 主会话被归档了。Harness 对归档会话的 `agent/pre-step` 直接拒绝：每份报告送达都变成 `turn/end blocked`，一个模型请求都没发出，所以没有工单被验收。这一点在会话日志（15:01 的 turn 11、15:20 的 turn 12 都是 blocked）和 profile 的 `archivedSessionIds` 里都能查到，而工单状态上看不出来。插件现在会在解析自己名下的会话时解除归档。
- `llsa_start_ticket` 增加返回 `ticketId`（等一小会儿让创建工单的 pass 跑完），因为接收只存 trigger。协调者此前拿不到自己工单的任何句柄：`collab_status` 返回的是调用者自己的 run，不是工单。
- 验证：typecheck 通过，包内测试 157 项中 156 项通过；剩下那条 `local-artifacts` 的 junction 断言在沙箱里失败，与本次改动无关（本机 `mklink /J` 产生的目录 Node 报成普通目录）。
## 未发布 — 运行预算提到 2000 万，纠正「工具目录」限制的判断

- `maxRunTokens` 默认从 2000000 提到 20000000（`DSH_LLSA_MAX_RUN_TOKENS` 可覆盖）。按 300 多个工具、单请求约 12 万 token 估算，16 步就顶满 200 万；实测 8 个文件已写完，第 16 步仍报 `Run token admission budget exceeded`。
- 工单 worker 预设的 persona 补一句：工单要求分派时必须用 `collab_delegate`。此前任务写明「按天分派」，worker 一次都没调，自己串行写完了 8 个文件。
- 纠正「协作模式会话继承 profile 工具目录」那一节的判断：288 个工具里 255 个来自单个 MCP 服务（`mcp__rea__*`），既不是 profile 的全部工具，也不是插件遮得住的。可用的开关在配置层——在声明该 MCP 的那一层设 `disabled: true`，按构成推算工具数会降到 33（协作模式）/ 48（worker）。指南按这组实测数字重写，并写明两个坑：profile 层改不动全局层条目（只会留下 `patch: entry "rea-mcp" not found`），以及工具数要用会话日志的 `request/header` 量、不要看界面。
- 指南里 `DSH_LLSA_MAX_RUN_TOKENS` 的默认值从 300000 更正为 20000000：代码早已改过，文档漏了两轮。
- 修复指南里被转义吃掉的三个词：`tools.restrict()`、`allowPaidManagedChildren`、`false` 在文件里原本是裸的 `\t` / `\a` / `\f` 控制字符，渲染出来少了首字母。同时把「两个注意点」改成与列表条数一致的「四个注意点」。
## 未发布 — 撤掉协作模式的工具遮罩，记录为已知限制

- 移除 `modeOnly` / `ensureModeMask` 与 `llsa_unrestrict`：`tools.restrict()` 只作用于全局工具、且逐名点名，在预设作用域下不稳定——日志显示 337 个全局工具已 deny，该会话的请求仍带 288 个工具定义。继续维护一段不生效的复杂逻辑不如明确写清。
- 协作模式预设仍然挂载 fs / fs-search / pwsh / todo / web，因此它自己的读写、命令、联网能力不受影响。
- 组合插件指南新增「已知限制：协作模式会话继承 profile 的工具目录」，并给出缓解办法（减少该 profile 挂载的插件，或用精简 profile 跑工单）。
## 未发布 — 运行预算默认值与配置覆盖陷阱

- `maxRunTokens` 默认从 300000 提到 2000000：在这个 profile 里工具定义有 300 多个，单个请求的估算就可能顶满 300000，工单会直接报 `Run token admission budget exceeded`。
- 插件指南写明：在 profile 的 `cordis.patch.yml` 里写 `- id: llsa` + `config` 是**整体替换**而非合并。只覆盖 `maxRunTokens` 会把 `allowPaidManagedChildren`、`maxOutputTokens`、`stateDir` 等一起冲掉，退回默认值——这正是"授权了却仍然报 No free local model"的原因。
## 未发布 — 允许派发到付费子 Agent

- `allowPaidManagedChildren` 在组合包和启动器里都改为 `true`。此前它是 `false`，而没有本地子模型路由时 `collab_delegate` 会直接报 `FREE_CHILD_UNAVAILABLE`——等于在普通机器上永远无法分派，多 Agent 这个核心能力是死的。
- 子 Agent 走用户配置的模型账号计费，仍受 `maxRunTokens` 与金额策略约束；想完全关闭分派时把它改回 `false`。
- 组合插件指南补了一条相应说明。
## 未发布 — 上限可配置

- 四个输出/预算上限都改为环境变量可覆盖：`DSH_LLSA_MAX_OUTPUT_TOKENS`（子 Agent，8192）、`DSH_LLSA_MAX_RUN_TOKENS`（单工单，300000）、`DSH_LLSA_COORDINATOR_MAX_OUTPUT_TOKENS`（协调者，16384）、`DSH_LLSA_WORKER_MAX_OUTPUT_TOKENS`（工作项，8192）。
- 默认值保持不变：直接调大会去掉费用护栏，而且超过模型自身输出上限只会报错。
- 组合插件指南补了一张上限表，并说明多文档任务应让各分支各写文件，而不是让协调者一次写完。
## 未发布 — 放宽单轮输出上限

- 委派子 Agent 的输出上限从 1536 提到 8192：`harness-bundle/cordis.patch.yml` 与启动器都改了，启动器可用 `DSH_LLSA_MAX_OUTPUT_TOKENS` 覆盖。
- `/collab` 本机任务的输出上限从 1024 提到 4096，并新增 `localTaskMaxOutputTokens` 配置（上限不超过 `maxOutputTokens`）。
- 说明：普通 DSH 对话不受这些上限影响；工单协调者仍是 16384、工作项会话 8192，本次未改。

## 未发布 — 已有 DSH 安装实测与文档修正

- 在一个新建的 DSH 配置上实测插件通道：安装约 27 MB / 8 个包 / 9 秒，启动后 `/orchestrator/local` 与 `/collab` 均返回 200；README 与组合插件指南把这组实测值替换掉原先的估算。
- 安装命令里的 `--host` / `--port` 在 PowerShell 下必须加引号：`dsh.ps1` 会把数字参数当整数转发，报 `--port must be a number, got "--no-open"`。
- 补充说明 `pnpm peers check` 报 6 个 missing peer 属于预期：`@deepseek-ai/*` 由宿主运行时提供，不装进配置。

## 未发布 — LeanLink MCP npm 包与防漂移

- 新增生成包 `packages/leanlink-mcp/`，发布名 `@dsh-llsa/leanlink-mcp`；版本跟随根 `package.json`。
- 新增 `workbuddy/sync-expert.mjs`：从 `packages/codex/leanlink/` 生成 npm 包与专家包离线副本，并写 `SOURCES.json` 哈希清单。`--check` 检测任一副本漂移；`--install` 同步到本机专家目录。
- 专家团 `bin/setup.mjs` 优先安装并指向 npm 包，失败时回退到包内生成副本。
- `package.json` 增加 `sync:workbuddy` / `verify:workbuddy`，CI 在 `check` 后执行 `verify:workbuddy`。

## 未发布 — 专家团自助配置与一键入口

- `llsa-collab-team` 专家包内置精简版 LeanLink MCP 服务与 `bin/setup.mjs`：首次使用时自检工具、合并 `mcp.json`、安装技能并跑隔离冒烟；用户只需在连接器页点一次 Trust，不再依赖预先克隆仓库。
- 主理人 MD 增加 Phase -1 环境自检与自助配置流程；专家包 README、WorkBuddy 适配说明与中英 README 同步更新一键添加链接。
- 打包体积约 36 KB，包含 18 个文件；头像仍为轻量本地 JPEG。

## 未发布 — WorkBuddy 端与多端通用安装包

- 新增 `workbuddy/` 适配包：`install.mjs` 一条命令检查 Node、合并 `mcp.json`、安装 `leanlink-collab` 技能并跑隔离冒烟验证；`smoke.mjs` 可独立复核 MCP 闭环。
- 新增 WorkBuddy 专家团 `llsa-collab-team`：主理人、分支研究员、证据验收员三角色，内嵌协作技能与头像，可打包分享。
- `leanlink` MCP 是标准 stdio 服务，同一份归档可供 WorkBuddy、Codex 与任意本地 MCP 宿主复用；各端只做薄适配。
- 新增可发布的单页介绍站 `workbuddy/site/`，展示架构、实测数据、多端入口与 WorkBuddy 三步上手。

## 未发布 — 三条分发通道

- `pack:release` 现在产出三个面向不同用户的归档，共用同一个版本号：整包 `dsh-llsa-<版本>.tgz`、宿主插件 `dsh-llsa-harness-bundle-<版本>.tgz`、Codex 插件 `dsh-llsa-codex-<版本>.tgz`。CI 的上传与跨平台比对自动覆盖新归档。
- 新增 Codex 归档（约 23 KB，无 npm 依赖）：构建好的本机市场目录，解压后用 `codex plugin marketplace add` 安装，不需要 DSH。
- `packages/codex/.codex-plugin/plugin.json` 的版本与根版本对齐，打包时会校验，避免出现通道版本漂移。
- `harness-bundle` 不再锁死宿主版本：peer 与 `engines.dsh` 改为 `>=0.2.2-rc.1 <0.3.0`，同一基线的预发布版本可以直接加载；组件不再因为 `0.2.2-rc.5` 这类补丁版本而拒绝启动。
- 兼容性守卫改为按基线判定：`0.2.2` 系列的任意预发布可以加载，未测试过的版本只记一条警告；跨基线仍然拒绝启动。
- README 中英双版增加“选择安装方式”表：按是否已有 DSH、是否只用 Codex 给出下载量、装什么、前提。

## 未发布 — HUD 独立成项目

- `@dsh-llsa/hud` 及其开发历史移出本仓库，成为独立项目 [dsh-hud](https://github.com/TaoruiLiu19/dsh-hud)。它有自己的版本（0.5.0 起）、仓库、CI 与发布节奏；本仓库不再包含 HUD 源码，也不再在 CI 中检查它。
- `contracts/` 保留为**冻结副本**，只服务本仓库生产方的一致性测试。契约权威版本随 dsh-hud 发布，改动流程见 `contracts/README.md`。
- 移除两个实验性 HUD 宿主：Codex 分屏 HUD（`packages/codex/hud`、`packages/codex/hooks`）与 WorkBuddy 宿主（`packages/hud-workbuddy`）。它们未达到可用标准，且都依赖 HUD 源码目录。拆分前的状态保存在标签 `archive/hud-experiments-2026-12`。
- LeanLink for Codex 相应精简：不再注册生命周期 Hook，不再复制 HUD 渲染资源，插件描述改为“紧凑交接 + 可回查证据”。离线测试与 `smoke-codex-plugin.mjs` 同步收敛到安装、技能发现与 MCP 归档回查。

## 未发布 — 工单内置 CSV 执行

- 工单增加可随时切换的本机 CSV 处理，支持筛选、去重、分组计数和多文件批次。下游按产物引用读取已验收结果。
- 子 Agent 可在当前工单尝试中处理明确绑定的 CSV。使用范围和工单开关由宿主校验。
- 源码构建和安装包随附 Python 执行器及合成样例。

## 未发布 — HUD v1 行为修正

- 以宿主结构化提问视图、阻塞请求生命周期及审批事件驱动待确认，移除 HUD 工具文本解析；支持幂等、多对象、跨 turn 回复及取消清理。
- 固定 assignment 短名，脱敏并限制为 12 字，经 `agent.register` 发布；静默阈值改为服务端 20000ms，仅 running 可为 true。
- 新增不可变工具别名表、快照 `aliasVersion`、生产工具 ID 覆盖检查、标签边界及等待／恢复／静默回放夹具；补充 v1/v2 并存与同 PR 变更流程。本次保持 HUD `v: 1` 和组件版本不变。

## 0.4.2 — 协作可视化与输入引用

- 发布自带 Harness 的组合包和安装到现有 Harness Web 的组合插件。组合插件随配置分别保存状态，提供 LeanLink 与 Super-agent 工单入口。
- 协作记录和工单页面使用 Harness 的连接鉴权。在隔离 Web 配置中验证归档安装、访问边界和免模型计算回查。

- 增加父子 Agent 协作树、调用与回传连线、记录查看及压缩模拟；费用预测区分缓存命中、未命中、输出与额外开销。
- 原生工单支持按作用域保存输入版本与引用，支持长输入分页读取；用户追加要求后需要重新核对旧结果。
- 精简子任务交付并在成功提交后结束该轮，保留父 Agent 的验收步骤。
- 区分真实用量、估算与未知数据；预测节省不代表实际账单，也不承诺固定费用降幅。
- 组合包和三个组件统一为 0.4.2，固定 Harness 0.2.2-rc.1；已验证空目录源码构建和独立安装包启动。

- 组合包版本、文件名和计划标签统一读取根 package.json，安装验证同步使用该版本。
- CI 增加跨平台归档校验：重新计算文件哈希后比较 Ubuntu / Windows 的 SHA256SUMS。
- 拆分面板 HTML、CSS、浏览器 JS 与工具说明文本，构建时内联资源，安装包不依赖源码文件。

## 0.4.1 — 源码版本

本版本固定以下兼容组合。组件版本独立维护，组合发行负责固定依赖关系。

| dsh-llsa | @dsh-llsa/collab | @dsh-llsa/superagent | @dsh-llsa/launcher | Harness |
|---|---|---|---|---|
| 0.4.1 | 0.4.1 | 0.1.1 | 0.4.1 | 0.2.2-rc.1 |

### 破坏性变更

- 最低 Node.js 版本统一为 `24.11.0`，满足本版构建工具链要求；npm 要求为 `11` 或以上。
- 宿主兼容目标固定为 DeepSeek Harness `0.2.2-rc.1`，同步对齐 Cordis、Schemastery 与相关 DSH 依赖；不再沿用 `0.2.1-alpha.2` 的预发布兼容范围。
- 组件采用 `@dsh-llsa/collab`、`@dsh-llsa/superagent` 和 `@dsh-llsa/launcher` 名称。候选包保留 `private: true`，这些名称不表示已注册或拥有对应 npm scope。
- 协作插件、执行插件与启动器分别打包；`dsh-llsa` 组合包只负责固定依赖与启动入口，不再内嵌业务 bundle。
- 统一使用 npm 与各安装单元的 `package-lock.json`。源码使用 `npm ci`、`npm run build`、`npm start`；安装构建包时无需再次构建。
- 旧版 `.tgz` 从当前源码树移除；新构建产物在 `artifacts/` 生成，不再直接提交进 Git。

### 修复与维护

- 补充可审阅的 TypeScript 启动器源码、构建入口、依赖检查与发行打包脚本。
- 增加重复打包校验与独立安装包验证：解包、按 lockfile 安装，在空配置下检查启动与服务注册，无需模型凭据。
- 增加类型检查、关键行为的回归测试与 CI，锁定解析、迁移、请求校验等已有约束。
- 对齐宿主 peer 版本与开发依赖，补充运行时版本检查，减少版本混装带来的配置与服务注册问题。
- 补充根许可证与来源说明，保留上游派生代码的版权信息。
- 重写 README，补齐安装路径、首次任务示例、兼容矩阵、数据备份和故障排查；增加突出多 Agent 协作与 LeanLink 紧凑通信的原创矢量产品海报。

### 已知限制

- 默认入口面向本机使用；本版不把外部仓库操作、自动发布或公网部署作为快速开始功能。
- 本机保存记录不等于离线推理，模型调用仍需使用者配置 API。
- 不承诺固定 token 降幅、费用降幅或任务正确率，真实任务结果需要核对。
- 尚未提供适配任意现有 Harness 实例的一条命令插件安装流程；快速开始会启动一份指定版本的 Harness。
- 构建验证状态见 GitHub Actions；源码更新不等于已经创建正式 Release。

## 0.4.0 — 历史版本

- 提供本机任务提交、状态查看与结果查询。
- 发布物与源码安装流程尚未统一。升级到 0.4.1 时请使用对应版本的完整源码或构建包，避免混用旧依赖与旧启动脚本。
