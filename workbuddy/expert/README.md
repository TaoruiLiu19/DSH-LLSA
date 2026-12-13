# LLSA 协作团

几个 Agent 分头查资料，交接只给短引用；原文留在本机，需要时按引用翻出来核对。验收结果也一并记下。

源码、基准数据和问题反馈：[github.com/TaoruiLiu19/DSH-LLSA](https://github.com/TaoruiLiu19/DSH-LLSA)

## 类型

Team 型（多角色协作团队），行业分类：04-DataAI（数据智能 / 大模型应用）。

## 角色

| 角色 | 名字 | 职责 |
|---|---|---|
| llsa-collab-team-team-lead | 顾交齐 | 建队、登记输入、派工、落盘验收、汇编 |
| llsa-branch-researcher | 查有据 | 分支调查、结论与证据归档、短引用回传 |
| llsa-evidence-reviewer | 验必核 | 按引用回查原文、给出明确验收意见 |

## 一键添加

[在 WorkBuddy 中添加 LLSA 协作团](https://www.workbuddy.cn/work/launch/?sharecode=6qfb43aAb1Lm8EHJp3DVyWv83SwTAuIL-JZ1uHNDGGh7p9qmiPwNsnpyUggtnCVT&expertname=LLSA+%E5%8D%8F%E4%BD%9C%E5%9B%A2&buddy_type=workbuddy)

## 前置条件与自助配置

专家团已包含本地 `leanlink` MCP 服务和 `leanlink-collab` 技能。首次使用时，若尚未配置工具，请在 Node.js 24.11 或更高版本上运行包内脚本。

```sh
node "<expert-dir>/bin/setup.mjs"
```

脚本会先核对文件哈希，再在临时存档中测试五个本地工具，通过后合并 `mcp.json` 并安装技能。最后到 WorkBuddy 连接器管理页找到 `leanlink`，核对服务路径并点 **Trust**，新开会话即可使用。

包内服务与独立 npm 服务共用源码，版本写在 `bin/leanlink/SOURCES.json`。安装无需联网，配置完成后请保留专家包目录。

若已有 DSH-LLSA 仓库，也可在仓库根目录运行 `node workbuddy/install.mjs`，效果相同。

## 试试这样问我

1. 用 LeanLink 让两个子 Agent 分别核对这两份资料，只回传引用和结论，最后按证据验收
2. 把上一轮被拒绝的分支结果找出来，回查原文并说明原因
3. 继续上次那个协作工单，只提交新增改动，不要重发全文

## 头像

头像位于 `avatars/`，四张 JPEG 合计约 11 KB。
