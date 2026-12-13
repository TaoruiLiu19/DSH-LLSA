# LeanLink MCP 工具契约

状态目录默认 `~/.leanlink-codex/archive/leanlink.sqlite`，可用 `CODEX_LEANLINK_HOME` 覆盖。引用格式为 `ll1:<22 个 base64url 字符>`。所有工具都要求 `workspace` 和 `run`。

## 公共约束

- `ID_PATTERN`：`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$`，适用于 `workspace`、`run`、`step`、`opId`。
- `text` 上限：1,048,576 UTF-8 字节。
- `read.bytes` 范围：1–16,384，默认 4,096。
- `lookup.limit` 范围：1–50，默认 12。
- 写操作靠 `(workspace, run, opId)` 幂等；同一 `opId` 换参数会返回 `OP_CONFLICT`。
- 未显式传入的可选参数由服务端填默认值，重试时保持参数完全一致。

## 工具表

| 工具 | 必填参数 | 可选参数 | 作用 |
|---|---|---|---|
| `leanlink_submit` | `opId`, `expectedVersion`(≥0), `text` | — | 登记或修订本轮原始输入。新 run 用 `expectedVersion: 0`；返回 `inputVersion` 与输入 `ref`。 |
| `leanlink_checkpoint` | `opId`, `inputVersion`(≥1), `step`, `text` | `kind`=`checkpoint`\|`result`（默认 checkpoint）, `summary`(≤160 字) | 保存步骤检查点或待验收结果；返回 `ref`。结果必须属于当前 `inputVersion`。 |
| `leanlink_review` | `opId`, `ref`, `decision`=`accepted`\|`rejected`, `reason`(1–320 字，非空) | — | 对某个 `result` 记录验收决定；同一结果只能验收一次。 |
| `leanlink_lookup` | `workspace`, `run` | `step`, `afterSeq`(默认 0), `throughSeq`, `limit` | 分页列出条目元数据（seq/kind/ref/step/byte_count/summary/decision/reason），不返回正文。 |
| `leanlink_read` | `ref` | `start`(默认 0), `bytes` | 按 UTF-8 字符边界读取正文页；返回 `text`, `totalBytes`, `nextStart`, `sha256`。 |

## 分页与游标

- `lookup` 固定一次查询的 `throughSeq`，用 `nextAfterSeq` 作下一次的 `afterSeq`；`nextAfterSeq` 为 `null` 表示读完。
- `read` 只能用返回的 `nextStart` 继续；`start` 落在多字节字符中间会报 `INVALID_CURSOR`。
- `nextStart` 为 `null` 表示正文已读完。

## 常见错误

| 错误码 | 含义 | 处理 |
|---|---|---|
| `INVALID_ARGUMENT` | 参数缺失、类型错、多余字段、文本超限 | 按 schema 修正后重试，用同一 `opId` |
| `OP_CONFLICT` | 同一 `opId` 对应不同写入 | 换新的 `opId` |
| `VERSION_CONFLICT` | `submit` 的 `expectedVersion` 不是当前版本 | 先 `lookup` 取 `inputVersion` 再提交 |
| `NOT_FOUND` | run 不存在或 ref 不属于该 workspace/run | 先 `submit` 建 run，或核对 ref |
| `STALE_INPUT` | 结果属于旧输入版本 | 用新版本重新产出结果 |
| `INVALID_TARGET` | 验收目标不是 `result` 条目 | 只对 `kind:"result"` 的 ref 做 review |
| `ALREADY_REVIEWED` | 结果已有验收记录 | 提交新结果再验收 |
| `INVALID_CURSOR` | 游标越界或不在 UTF-8 边界 | 使用返回的 `nextAfterSeq` / `nextStart` |
| `ARCHIVE_BUSY` | 归档写入冲突 | 用同一 `opId` 重试 |
| `MANAGED_RUN` | 该工单由 Codex 管理分支、文件或复核状态 | 可查询原文，需在原宿主继续处理或另建普通文本工单 |

## 写入顺序示例

```
leanlink_submit(workspace, run, opId="s1", expectedVersion=0, text=原始输入)
→ inputVersion=1, inputRef=ll1:...

leanlink_checkpoint(workspace, run, opId="w1", inputVersion=1, step="module-a",
                    kind="result", text=分支结论与证据, summary="...")
→ resultRef=ll1:...

leanlink_lookup(workspace, run, step="module-a") → 找到 resultRef
leanlink_read(workspace, run, ref=resultRef)     → 核对正文
leanlink_review(workspace, run, opId="r1", ref=resultRef,
                decision="accepted", reason="证据与结论一致")
```
