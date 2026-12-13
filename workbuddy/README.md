# 在 WorkBuddy 或通用 MCP 宿主上使用 LeanLink

分支把证据写进本地 SQLite，交接一条 `ll1:` 引用。主 Agent 凭引用读回原文，验收决定与输入版本一起保存。宿主负责选模型、派工和计费。这里的 MCP 服务只提供五个本地工具，运行时不会启动 Codex 或调用模型。

## WorkBuddy

需要 Node.js 24.11 或更高版本。在仓库根目录运行以下命令。

```sh
node workbuddy/install.mjs
```

安装器先在临时目录验证服务，再合并 `mcp.json`、安装 `leanlink-collab` 技能。默认配置目录为 `~/.workbuddy`，可用 `WORKBUDDY_CONFIG_DIR` 指定。已有连接器的环境变量会保留。若替换原有 `leanlink` 连接器，原文件将留作备份。

在 WorkBuddy 的连接器管理页打开自定义连接器，核对 `leanlink` 的路径后点 **Trust**，新开会话试一句话。

> 让两位 Agent 分别核对这两份资料，只回传结论和短引用。逐项读回证据，记录验收决定和原因。

要直接使用主理人、分支研究员和验收员，可选 [本分支的离线专家包](llsa-collab-team.zip) 和 [专家包说明](expert/README.md)。解压后，运行 `node "<expert-dir>/bin/setup.mjs"`。本分支的专家包自带完整本地服务，安装时无需访问 npm。使用时保留原服务目录。

[WorkBuddy 专家分享页](https://www.workbuddy.cn/work/launch/?sharecode=6qfb43aAb1Lm8EHJp3DVyWv83SwTAuIL-JZ1uHNDGGh7p9qmiPwNsnpyUggtnCVT&expertname=LLSA+%E5%8D%8F%E4%BD%9C%E5%9B%A2&buddy_type=workbuddy) 的版本可能较早。[静态介绍](https://llsa-collab-tool.app.workbuddy.host/?sharecode=3OOYNBI2HL) 仅供查看。

## 通用 MCP 配置

将路径改为本机仓库位置。Windows 可将 `command` 设为 `node.exe` 的绝对路径。

```json
{
  "mcpServers": {
    "leanlink": {
      "command": "node",
      "args": ["/absolute/path/to/DSH-LLSA/packages/leanlink-mcp/bin/server.mjs"]
    }
  }
}
```

| 工具 | 用途 |
| --- | --- |
| `leanlink_submit` | 登记输入，返回版本与引用 |
| `leanlink_checkpoint` | 保存分支结果或检查点 |
| `leanlink_lookup` | 查找引用、状态与验收记录 |
| `leanlink_read` | 分页回查原文 |
| `leanlink_review` | 记录通过或拒绝及理由 |

[五个工具的输入与示例](skill/references/tool-contract.md) · [独立 npm 服务](../packages/leanlink-mcp/README.md) · [Codex 专用适配器](../packages/codex/README.md)

## 与 Codex 共用存档

默认库是 `~/.leanlink-codex/archive/leanlink.sqlite`。用 `CODEX_LEANLINK_HOME` 指定存档根目录，或用 `CODEX_LEANLINK_WORKSPACE` 限定工作区。多个宿主共用同一目录意味着它们能访问同一批资料，应仅在授权范围相同时共用。

普通文本工单可跨端读写。带有分支计划、文件计划、Quick 回执或分审记录的专用工单在这里可查询原文，写入时返回 `MANAGED_RUN`。需继续验收时请回到原宿主。

## 离线验证和同步

五工具实现维护在 [packages/leanlink-mcp/bin](../packages/leanlink-mcp/bin/)。`npm run sync:workbuddy` 会更新专家包副本、技能和来源哈希。修改后运行以下两项检查，无需登录模型服务。

```sh
npm run verify:workbuddy
npm run smoke:workbuddy
```

第一项对照源码、版本和 [SOURCES.json](expert/bin/leanlink/SOURCES.json)。第二项使用临时配置验证两个安装器、工具列表和共享库兼容性。
