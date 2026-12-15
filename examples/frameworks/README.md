# 在工作流中预览复核 · Preview a review in your workflow

## 先看调用计划 · Check the plan

从仓库根目录运行。需要 Node.js 24.11+ 和 Python 3.10–3.13。五个示例共用[同一份任务](pair_demo.py)，计算已确认供应 12 件、需求 15 件的缺口。以下命令直接运行同步桥接，无需安装 SDK，也不启动 Python 事件循环。

Run from the repository root with Node.js 24.11+ and Python 3.10–3.13. All five examples use the [same task](pair_demo.py) with 12 confirmed units of supply and 15 of demand. This command runs the synchronous bridge without an SDK or an event loop.

```sh
python examples/frameworks/langgraph_pair.py --offline
```

| 返回字段 · Result | 含义 · Meaning |
| --- | --- |
| `plannedTurns: 3` | 空存档需要两次分审、一次汇总。An empty archive needs two readers and a final review. |
| `newTurns: 0` | 预览没有请求模型。The preview sends no model requests. |
| `sdkExecuted: false` | 只验证了 Python 到 Node.js 的本地预览，未运行框架。Only the local Python-to-Node.js preview ran. |
| `sdkExecuted: true` | SDK 调度了一次回调并原样返回预览。实际版本见 `sdkVersion`。The SDK invoked the callback once and returned the exact preview. See `sdkVersion` for the installed version. |

## 验证真实框架 · Verify the SDK

在独立 Python 环境安装一行中的 SDK，再用 `--sdk` 验证。Google ADK 需要 Python 3.11+。框架无法运行时命令以非零状态退出。所有示例只访问临时存档，不会运行模型。

Install one SDK in a separate Python environment and use `--sdk` to require a real round trip. Google ADK needs Python 3.11+. The command exits with an error if the framework cannot run. All examples use a temporary archive and make no model calls.

| 框架步骤 · Stage | 安装 · Install | 验证 · Verify |
| --- | --- | --- |
| [LangGraph node](langgraph_pair.py) | `python -m pip install langgraph==1.2.24` | `python examples/frameworks/langgraph_pair.py --sdk` |
| [LangChain runnable](langchain_pair.py) | `python -m pip install langchain-core==1.7.7` | `python examples/frameworks/langchain_pair.py --sdk` |
| [CrewAI Flow](crewai_pair.py) | `python -m pip install crewai==1.15.44` | `python examples/frameworks/crewai_pair.py --sdk` |
| [AutoGen AgentChat](autogen_pair.py) | `python -m pip install autogen-agentchat==0.7.5` | `python examples/frameworks/autogen_pair.py --sdk` |
| [Google ADK agent](adk_pair.py) | `python -m pip install google-adk==2.15.1` | `python examples/frameworks/adk_pair.py --sdk` |

不带参数时优先使用已安装的 SDK。若 SDK 未安装，或 Windows 等受限环境无法启动 `asyncio`，程序会显示 `SDK NOT RUN` 和原因，再用 `SyncPairFlow` 预览。事件循环启动等待上限为 5 秒。框架步骤一旦开始，失败直接报错，不会重发。自动切换仅用于示例的零调用预览。

Without flags the examples try the installed SDK first. If the package is absent or `asyncio` cannot start within five seconds, as on some restricted Windows hosts, the CLI reports `SDK NOT RUN` with the reason and previews through `SyncPairFlow`. Errors after the framework stage starts stop the demo without retry. Only the zero-call demo can switch to a local preview.

离线回归 · Offline CLI tests

```sh
python -B -m unittest discover -s examples/frameworks -v
```

## 授权后执行 · Run after approval

框架不会自动接管请求。把下面的函数放在本目录，按需替换 `run_stage` 的导入。宿主提供异步授权函数 `approve(task, plan)`，向用户展示材料及调用上限，明确获准后才返回 `True`。实际执行会使用本机已登录的 Codex 额度。

Integration is explicit. Place this code beside the examples and import the desired `run_stage`. The host supplies an async `approve(task, plan)` callback that shows the user the inputs and call limit and returns `True` only after approval. Execution uses the signed-in Codex account.

```python
from langgraph_pair import run_stage
from pair_demo import PairFlow, TASK

async def review(task, approve):
    async with PairFlow("orders-v1", patient=True) as flow:
        return await run_stage(lambda: flow.review(task, approve=approve))

# In your async application: await review(TASK, approve)
```

已有节点或 Agent 时，直接在原步骤中调用 `await flow.review(task, approve=approve)`。无需再创建一套调度器。同步宿主用 `SyncPairFlow.review` 和同步授权回调。默认最多 3 次调用，可用 `max_turns` 降低上限。没有授权回调或回调未明确返回 `True` 时，不会发起新模型调用。零调用回放可直接使用 `flow.review(task, max_turns=0)`。仅返回已核验的最终文本，查看原始回执或恢复中断请使用 `preview`、`run` 和 `preview_resume`。不要让宿主对审核异常自动重试。

Inside an existing node, call `await flow.review(task, approve=approve)` directly. Synchronous hosts use `SyncPairFlow.review` with synchronous approval. Set `max_turns` to lower the default cap of three. New calls require an explicit `True` from the host callback. Use `max_turns=0` for replay only. The helper returns verified text. Use the lower-level API for receipts and recovery. Avoid automatic host retries.

同一权限范围内复用工作区。只改 `summary` 可复用已验收的两侧，改 `shared` 会让两侧重新核算。[路由与预算](../../packages/codex/README.md)

Keep a stable workspace per permission scope. A `summary` change can reuse both approved readers. A `shared` rule change invalidates both. [Routing and budgets](../../packages/codex/README.en.md)
