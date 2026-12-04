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

专家团依赖 `leanlink` MCP 和 `leanlink-collab` 技能；技能随包附带，MCP 服务优先从 npm 获取。首次使用时，主理人会先看工具在不在；若不在，直接运行包内脚本即可：

```sh
node "<expert-dir>/bin/setup.mjs"
```

脚本会检查 Node，然后优先安装 `@dsh-llsa/leanlink-mcp` 并让 MCP 指向它；npm 装不上或跑不通时，回退到包内的同一份生成副本。之后合并 `mcp.json`、安装技能并做一次冒烟验证。最后到 WorkBuddy 连接器管理页 → 自定义连接器 → 给 `leanlink` 点 **Trust**，再回来继续。

发布 npm 包前，包内副本可离线使用；发布后两者由同一份仓库源码生成，版本写在 `bin/leanlink/SOURCES.json`。

若已有 DSH-LLSA 仓库，也可在仓库根目录运行 `node workbuddy/install.mjs`，效果相同。

## 试试这样问我

1. 用 LeanLink 让两个子 Agent 分别核对这两份资料，只回传引用和结论，最后按证据验收
2. 把上一轮被拒绝的分支结果找出来，回查原文并说明原因
3. 继续上次那个协作工单，只提交新增改动，不要重发全文

## 头像

头像为轻量 128×128 JPEG，位于 `avatars/`，四张合计约 11 KB。如需替换：PNG/JPG，建议 512×512，单张不超过 500KB。

## 打包分享

```bash
python3 scripts/package_expert.py <expert-dir>
```
