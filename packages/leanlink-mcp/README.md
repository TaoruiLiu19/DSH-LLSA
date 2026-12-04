# @dsh-llsa/leanlink-mcp

LeanLink MCP 服务：给 LLSA 的多智能体协作提供版本化输入、短引用交接、验收记录和原文回查。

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

源码与问题反馈：https://github.com/TaoruiLiu19/DSH-LLSA
