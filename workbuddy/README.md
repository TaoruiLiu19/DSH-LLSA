# LeanLink 多端通用安装包

LLSA 的多智能体协作核心是一个**标准 MCP over stdio 服务**，不绑定任何宿主。Codex 插件、WorkBuddy、以及任何支持本地 MCP 的 Agent 宿主，都接同一个 `leanlink` 服务，共用 `~/.leanlink-codex/archive/leanlink.sqlite` 里的版本化输入、短引用、验收记录和原文。

[一键添加「LLSA 协作团」专家](https://www.workbuddy.cn/work/launch/?sharecode=6qfb43aAb1Lm8EHJp3DVyWv83SwTAuIL-JZ1uHNDGGh7p9qmiPwNsnpyUggtnCVT&expertname=LLSA+%E5%8D%8F%E4%BD%9C%E5%9B%A2&buddy_type=workbuddy)——专家包自带 MCP 服务和配置脚本，首次使用会自助完成安装，只需人工点一次 Trust。

## 一条命令装好 WorkBuddy 端

```sh
node workbuddy/install.mjs
```

脚本会自动：检查 Node ≥ 24.11 → 合并 `mcp.json` → 安装 `leanlink-collab` 技能 → 跑一次隔离冒烟验证。

**还剩一步人工操作**：打开 WorkBuddy 连接器管理页 → 自定义连接器 → 找到 `leanlink` → 点 **Trust**。这是 WorkBuddy 的安全设计，脚本不能代点。之后新开会话，直接说"用 LeanLink 让两个子 Agent 核对这两份资料"即可。

配置目录默认 `~/.workbuddy`，可用 `WORKBUDDY_CONFIG_DIR` 覆盖。

## 在 WorkBuddy 里添加「LLSA 协作团」

打开[一键添加专家团](https://www.workbuddy.cn/work/launch/?sharecode=6qfb43aAb1Lm8EHJp3DVyWv83SwTAuIL-JZ1uHNDGGh7p9qmiPwNsnpyUggtnCVT&expertname=LLSA+%E5%8D%8F%E4%BD%9C%E5%9B%A2&buddy_type=workbuddy)，会把三个角色（主理人、分支研究员、证据验收员）和协作技能复制到你自己的 WorkBuddy，之后从专家中心直接开工。

专家团自带配置脚本：首次使用时先看 `leanlink` 工具在不在，不在就优先安装 npm 包 `@dsh-llsa/leanlink-mcp`，装不上再用包内的生成副本兜底。用户仍需在连接器管理页 Trust 一次 `leanlink`。已有仓库时，先跑上面的 `install.mjs` 也可以，效果一样。

另一个链接是[静态展示页](https://llsa-collab-tool.app.workbuddy.host/?sharecode=3OOYNBI2HL)，只用于介绍和看图，不能在上面跑任务。

## npm 包与防漂移

仓库里的 `packages/codex/leanlink/` 是唯一源码。`workbuddy/sync-expert.mjs` 会从它生成两份副本：

- `packages/leanlink-mcp/`：可发布的 `@dsh-llsa/leanlink-mcp`
- `workbuddy/expert/bin/leanlink/`：专家包里的离线兜底副本

两份都带 `SOURCES.json` 哈希清单。`npm run verify:workbuddy` 会检查任何一份是否与源码漂移，CI 已经接入这道检查。改了核心后先跑 `npm run sync:workbuddy`，再提交生成物和清单。

发布 npm 包：

```sh
npm login
cd packages/leanlink-mcp
npm publish --access public
```

发布后，专家团首次配置会优先装这个包；包没发布或装不上时仍可用离线副本。

## 多端怎么用

| 端 | 接入方式 | 状态 |
|---|---|---|
| **WorkBuddy** | 本目录的一键脚本 + `leanlink-collab` 技能 + 专家团 | 本包提供 |
| **Codex** | `packages/codex` 插件市场，含 MCP 与 `leanlink` 技能 | 已有，见 `packages/codex/README.md` |
| **通用 MCP 宿主** | 任意 MCP 客户端注册 `node <仓库>/packages/codex/leanlink/server.mjs` | 标准协议，开箱可用 |
| **DSH Harness** | `dsh-collab` / SuperAgent，含完整费用记账与 HUD 快照 | 独立栈，见根 README |

通用 MCP 配置示例：

```json
{
  "mcpServers": {
    "leanlink": {
      "command": "node",
      "args": ["/absolute/path/to/DSH-LLSA/packages/codex/leanlink/server.mjs"]
    }
  }
}
```

Windows 下把 `command` 换成 `E:/nodejs/node.exe`，`args` 用绝对路径。数据目录可用 `CODEX_LEANLINK_HOME` 改；`CODEX_LEANLINK_WORKSPACE` 可把服务钉在单一 workspace。

## 五个工具

`leanlink_submit`（登记输入版本）→ `leanlink_checkpoint`（保存分支结果，返回 `ll1:` 短引用）→ `leanlink_lookup` + `leanlink_read`（按引用回查原文）→ `leanlink_review`（验收/拒绝）。详细参数见 `skill/references/tool-contract.md`。

## 边界

- LeanLink 链路不记录费用或模型用量。需要记账请走 DSH 栈的 `dsh-collab`。
- 归档只保存明确传给工具的内容；对话正文仍留在原会话。
- 本包不替代 Agent 调度：WorkBuddy 用内置 Agent，Codex 用原生子 Agent，主理人只负责记录与验收。
