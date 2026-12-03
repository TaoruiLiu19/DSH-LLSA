# LeanLink for Codex

[English](README.en.md)

在 Codex 中使用 **LeanLink** 记录多 Agent 的分支结果、验收和原始证据。子 Agent 的结论按引用保存，之后可以取回当时的原文核对。

## 安装

需要 Node.js 24.11+ 和支持本地插件的 Codex。确认终端可以运行 `node` 和 `codex`。下载 DSH-LLSA 仓库源码后，在仓库根目录构建并注册本机插件市场。

```sh
node scripts/build-codex-marketplace.mjs
codex plugin marketplace add ./artifacts/codex-marketplace
codex plugin add leanlink-codex@dsh-llsa-codex
```

注册市场后，也可以在 Codex 桌面端的插件目录选择 **DSH-LLSA Codex**，安装 **LeanLink for Codex**。要使用归档工具，在新会话的 `$` 技能菜单中选择 **leanlink-codex:leanlink**。

## 试一个多 Agent 任务

在 Codex 输入以下请求。

> 使用两个子 Agent，各自检查一个独立模块。先保存本轮输入，对每个分支记录简短结论和原始证据引用。对照证据验收后汇总。最后展示其中一个分支的历史引用。

用 `leanlink_lookup` 找到历史步骤，按引用调用 `leanlink_read` 可取得当时保存的原文。后续纠正会产生新输入版本，旧记录仍可回查。

## 从工作流续接同一工单

已有编排程序可通过本机标准输入输出调用 Codex 续接适配器。它使用已登录的 Codex CLI，把同一工单的后续问题提交到已核验的原线程。

```sh
node packages/codex/continuation/coordinator-session.mjs ./codex-work-orders --model gpt-6.2-sol --effort high
```

编排程序逐行写入 JSON，逐行读取响应。首轮传 `id`、`scope`、`prefix`、`suffix`、`schema`。后续轮提供完整的授权材料 `prefix` 供本机校验，将上一份已验收回复的请求 ID 写入 `prior_key`。材料、输出约定或权限变化时，使用新的范围及请求 ID 重新提交。工单范围由编排程序绑定到用户、工单与授权版本。

查询原请求时复用原 ID 和输入并设置 `replay_only: true`。该模式会查找已知的原回执，查询不会启动推理。适配器在状态目录保存本机 SQLite 回执和审计日志。费用以供应商回执中的 `usage` 为准，`null` 表示用量未知。

## 权限与本机数据

- LeanLink 只归档明确传给其工具的内容。对话正文、工具参数和工具结果留在原会话。
- 默认数据目录为 `~/.leanlink-codex/`。如需更换，在构建市场和启动 Codex 时设置同一个绝对目录 `CODEX_LEANLINK_HOME`。
- 审批在 Codex 中完成。本插件不读取模型内部推理，也不代替宿主记录用量。

## 本地验证

运行 `npm --prefix packages/codex test` 执行离线测试。安装本机 Codex CLI 后，运行 `node scripts/smoke-codex-plugin.mjs`，可在隔离配置下验证插件安装、技能发现、MCP 归档与原文回查，生成响应来自本机模拟端点。

可视化浮窗已独立发布，见 [@dsh-llsa/hud](https://github.com/TaoruiLiu19/dsh-hud)。
