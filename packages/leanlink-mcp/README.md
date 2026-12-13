# @dsh-llsa/leanlink-mcp

此服务为 MCP 宿主提供版本化输入、短引用交接、验收记录和原文回查。仅使用本地 SQLite，不启动 Codex 或模型。需要 Node.js 24.11 以上。

## 从当前分支运行

在仓库根目录运行 `node packages/leanlink-mcp/bin/server.mjs`，由宿主通过标准输入输出通信。已安装的 npm 版本可能早于当前分支。

## 用 npx 直接跑

```sh
npx -y @dsh-llsa/leanlink-mcp@0.4.2
```

## 注册到 MCP 宿主

```json
{
  "mcpServers": {
    "leanlink": {
      "command": "npx",
      "args": ["-y", "@dsh-llsa/leanlink-mcp@0.4.2"]
    }
  }
}
```

Windows 下把 `command` 换成 `npx.cmd` 的绝对路径。归档目录默认 `~/.leanlink-codex`，可用 `CODEX_LEANLINK_HOME` 覆盖。

## 五个工具

`leanlink_submit` → `leanlink_checkpoint` → `leanlink_lookup` / `leanlink_read` → `leanlink_review`。参数细节见仓库 `workbuddy/skill/references/tool-contract.md`。

与 Codex 共用本地库时，普通文本工单可双向读写。带有分支计划、Quick 回执、分审记录或文件计划的工单在此接口只读，请从原宿主继续处理。

[源码与问题反馈](https://github.com/TaoruiLiu19/DSH-LLSA)
