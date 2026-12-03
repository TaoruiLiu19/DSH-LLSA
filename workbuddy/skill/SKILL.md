---
name: leanlink-collab
description: 本技能用于需要多个 Agent 分工、保留分支结论与原始证据、按引用验收并跨轮续接的任务。通过 LLSA LeanLink 本地 MCP 提供版本化输入、短引用交接、验收与原文回查；不适用于单文件小改动或无需证据的任务。
agent_created: true
---

# LeanLink 协作（WorkBuddy 版）

## 概述

把 LLSA 的 LeanLink 协作闭环接到 WorkBuddy：主 Agent 负责建 run、派工、验收和汇总；分支 Agent 只回报结论、证据原文和未决项；正文留在本地归档，交接只传 `ll1:` 短引用。整套链路只依赖本地 `leanlink` MCP 的 5 个工具，不依赖 DeepSeek Harness 或 DSH 运行时。

宿主可能把工具名显示为 `mcp__leanlink__leanlink_submit` 一类前缀形式；下文用短名 `leanlink_*` 指代同一组工具。

## 何时使用

- 多个 Agent 分头查资料、交叉核对或计算，结果需要验收与回查。
- 同一任务要跨轮续接，后续只发改动，不重发全文。
- 用户明确要求"给出处""保留原始证据""记录验收结论"。

不适用：单文件小修改、无证据需求的问答、纯格式转换。

## 工作流

### 1. 建 run 并登记输入

- 选 `workspace`（项目短名，如 `DSH-LLSA`）和 `run`（如 `20261203-collab-a1b2`），整条任务链保持不变。
- 调用 `leanlink_submit`，新 run 用 `expectedVersion: 0`，`text` 传原始输入全文；修订时传当前 `inputVersion`。
- 保存返回的 `inputVersion` 和输入 `ref`，随后派工必须带上它们。

### 2. 派工给分支 Agent

- 用 WorkBuddy 内置的 Agent 能力为每个子任务起一个 worker。
- 每份 brief 必须写清：`workspace`、`run`、`inputVersion`、输入 `ref`、唯一 `step`、目标、验收条件。
- 要求 worker 只返回结论、支持结论的证据原文、仍未确定的点；不要复述长背景。
- worker 能调用 MCP 时，让它自己写 `checkpoint`；否则由主 Agent 用 worker 返回的确切文本代写，绝不自行改写证据正文。

### 3. 保存分支结果

- 调用 `leanlink_checkpoint`，`kind: "result"`，`inputVersion` 用当前版本，得到结果 `ref`。
- 中间证据需要单独留档时用 `kind: "checkpoint"`，同样拿 `ref`。
- 交给父 Agent 或下一步只传：ref、step、≤160 字摘要、未决项。正文留在归档里。

### 4. 验收

- 先用 `leanlink_lookup` 找到 step 对应的结果条目。
- 再用 `leanlink_read` 按 `ref` 核对正文；长文本按返回的 `nextStart` 逐页读，不要跳页。
- 核对通过后再 `leanlink_review`：`decision` 为 `accepted` 或 `rejected`，`reason` 必须写具体依据。
- 输入发生修订时，旧版本结果不能验收；先 `submit` 新版本，再让分支重新产出结果。

### 5. 回查与续工

- 同一任务继续用原 `workspace`/`run`。按 `step`、`afterSeq`、`throughSeq` 翻历史，按 `ref` 精确回原文。
- 续接时只传新增内容和先前结果的 `ref`，不要重发整段输入。
- `read` 返回的 `sha256` 用于核对原文未被改动。

## 交接格式

分支回给父 Agent 的最小结构：

```
{"workspace":"DSH-LLSA","run":"20261203-collab-a1b2","inputVersion":1,"step":"module-a","ref":"ll1:xxxxxxxxxxxxxxxxxxxxxx","summary":"结论摘要","open":["未决项"]}
```

## 约束与边界

- ID 规则：字母或数字开头，后接最多 79 个字母、数字、`.`、`_`、`-`。`workspace`、`run`、`step`、`opId` 都遵守。
- 单次写入文本上限 1,048,576 字节；单次读取上限 16,384 字节。
- `opId` 幂等：重试同一写入必须复用原 `opId`；参数变了就要换新的 `opId`，否则报 `OP_CONFLICT`。
- 不编造证据；只归档明确传给工具的内容。对话正文和工具原始结果仍留在原会话。
- 本链路不记录费用或模型用量；需要费用记账时要另接 `dsh-collab`。
- 本技能不负责 Agent 调度本身，调度使用 WorkBuddy 内置的 Agent 能力。

## 资源

- `references/tool-contract.md`：5 个工具的完整参数表、错误码与分页细节。
