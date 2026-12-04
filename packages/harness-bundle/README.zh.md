# DSH-LLSA Harness 组合插件

[English](README.md) · [下载 Release](https://github.com/TaoruiLiu19/DSH-LLSA/releases) · [自带 Harness 的组合包](https://github.com/TaoruiLiu19/DSH-LLSA#readme)

在已有的 Harness Web 中运行本机多智能体工单。Super-agent 负责分派和验收，LeanLink 负责精简回传，保留可查的消息原文、证据和模型用量。

## 安装到专用 Web 配置

准备 **0.2.2 系列**的 **DeepSeek Harness CLI**（测试版本 `0.2.2-rc.1`）、**Node.js 24.11+**，并确保终端能找到 **pnpm**。插件接受该基线的任意预发布版本；基线不同会拒绝加载，而不是在未验证的宿主上运行。从 [GitHub Releases](https://github.com/TaoruiLiu19/DSH-LLSA/releases) 下载 `dsh-llsa-harness-bundle-<版本>.tgz`。

第一条命令会创建配置并打印配置内容，只需运行一次。如果已有名为 `llsa` 的配置，请将三条命令中的 `llsa` 都换成一个新名字，避免替换已有配置。

```sh
dsh --profile llsa --from-default-profile web --dump-config
dsh plugin --profile llsa add "<dsh-llsa-harness-bundle 归档的绝对路径>"
dsh --profile llsa --host "127.0.0.1" --port "3095" --no-open
```

实测一个新配置：安装约 **27 MB / 8 个包 / 9 秒**，启动后两个页面都能打开。

- **PowerShell 下数字参数加引号**，否则 `dsh.ps1` 会把它当整数转发并报 `--port must be a number`。
- **`pnpm peers check` 报 6 个 missing peer 是预期的**：`@deepseek-ai/*` 由宿主运行时提供，不装进配置。

1. 打开终端打印的 Harness 认证链接，后续使用同一浏览器和地址。
2. 在 Harness 模型设置中配置 DeepSeek 官方 API。新配置中的工单默认使用 DeepSeek Flash，提交工单会调用你配置的模型账号。
3. 打开 `http://127.0.0.1:3095/orchestrator/local`，把资料和任务一起粘贴进去。首次可试「把编号 `"007"` 转成 JSON，字段为 id，保留字符串和前导零」。
4. 打开 `http://127.0.0.1:3095/collab`，查看工单记录、保存的原文和模型用量。

这个插件支持文字答复和文件交付。在本机任务页选择「文件交付」，可以上传 UTF-8 资料或底稿，再从工单下载验收后的结果。执行额度不足时，工单提供草稿下载入口，也可由用户在原工作区继续执行。Web Collab 和 HUD 各有单独的安装指南。

## 调整上限

四个上限都能用环境变量覆盖，改完重启生效：

| 环境变量 | 默认 | 作用 |
|---|---:|---|
| `DSH_LLSA_MAX_OUTPUT_TOKENS` | 8192 | 单个子 Agent 的输出上限，同时是费用估算的预留值 |
| `DSH_LLSA_MAX_RUN_TOKENS` | 300000 | 单个工单累计 token 上限 |
| `DSH_LLSA_COORDINATOR_MAX_OUTPUT_TOKENS` | 16384 | 工单协调者的输出上限 |
| `DSH_LLSA_WORKER_MAX_OUTPUT_TOKENS` | 8192 | 工作项会话的输出上限 |

两个注意点：

- 调到**超过模型自身输出上限**不会让答复变长，只会让请求报错。先小步调，观察一次再继续。
- 多文档任务不要指望协调者一口气写完：让每个分支各写一份文件，协调者只写总览，单次调用自然就短了。
- 子 Agent 走你配置的模型账号计费，受 DSH_LLSA_MAX_RUN_TOKENS 约束。不想让插件分派时，把 llowPaidManagedChildren 改回 alse。
- **不要用 profile 覆盖单键**：在 ~/.dsh/profiles/<名字>/cordis.patch.yml 里写 `- id: llsa` + config 是整体替换而不是合并，只写一个键会把其余键（包括允许分派）一起冲掉，退回默认值。改上限请用上面的环境变量。

## 已知限制：协作模式会话继承 profile 的工具目录

协作模式是普通会话加了一份预设，它看得见的工具就是整个 profile 注册的工具。如果 profile 里挂了体积大的 MCP 服务（例如数百个逆向分析工具），这个会话每次请求都会携带它们的定义。DSH 的 	ools.restrict() 只作用于全局工具、且要靠工具名逐一点名，在预设作用域下不稳定，因此插件没有再去裁剪这份清单。要减轻影响，最直接的办法是减少该 profile 挂载的插件，或为工单单独使用一个精简 profile。

## 停止或卸载

按 **Ctrl+C** 停止 Harness。清除 Harness 地址的浏览器站点数据可退出当前浏览器会话。卸载时先停止 Harness，再运行 `dsh plugin --profile llsa remove @dsh-llsa/harness-bundle`。协作记录存放在该配置的 `dsh-llsa` 目录，需要留存时可复制备份。

[MIT 许可证](https://github.com/TaoruiLiu19/DSH-LLSA/blob/main/LICENSE) · [上游版权说明](https://github.com/TaoruiLiu19/DSH-LLSA/blob/main/NOTICE)
