# 对比自己的任务 / Compare your own tasks

把 [template.json](template.json) 复制到 `bench/custom/local/tasks.json`，替换三个任务名。为每个任务在单 Agent、原版 SuperAgent 和 DSH-LLSA 中设定同等模型、资料、预算与验收标准。从新任务开始，记录全部调用和重试。用同一规则填写 `delivered`、`score` 和 `maxScore`。

Copy [template.json](template.json) to `bench/custom/local/tasks.json` and replace the three task names. Use the same models, inputs, budget, and acceptance criteria across all arms. Start fresh, keep retries in scope, and score all deliverables using the same rubric.

- `totalCost` 填同一币种下按实测缓存估出的完整费用。或者在 `usageFiles` 中填写本轮一个或多个 `usage.json` 的相对路径，路径以任务 JSON 所在目录为准。记录覆盖整次任务时才使用结果对比。共享协调调用独立计量，能明确归属时计入。手填和导出两种用法择一。
- Fill `totalCost` with the complete observed-cache estimate in the same currency, or list relative `usage.json` paths in `usageFiles`. Include all recorded calls attributable to that run, including any separately measured shared coordinator calls you can allocate. Use one source per arm.
- 费用不全时用 `null` 保留未知。报告用 `≥` 标示导出文件里已知的小计，仅用完整估费计算协作税。完成或分数未知时同样填 `null`。
- Use `null` for unknown costs, scores, or delivery. The report marks partial known estimates with `≥` and calculates tax only from complete costs.

```sh
node bench/custom/report.mjs bench/custom/local/tasks.json bench/custom/local/comparison.md
```

此命令只读本地输入并生成表格。`local/` 由 Git 忽略。The command reads local inputs and writes a table without making model calls. Git ignores `local/`.
