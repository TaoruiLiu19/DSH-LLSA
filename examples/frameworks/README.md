# 把 LeanLink 放进现有工作流 · LeanLink in your workflow

选一行，在仓库根目录用独立 Python 环境安装对应 SDK，再运行右侧命令。示例使用真实框架调度一个步骤，核对“供应 12 件、需求 15 件”的[任务预览](pair_demo.py)。临时存档为空，因此会看到 `plannedTurns: 3` 和 `newTurns: 0`。两次分审和一次汇总都没有实际发出。

Choose one SDK and run its example from the repository root in a separate Python environment. Each framework schedules one [local preview](pair_demo.py) in a temporary workspace. An empty archive plans two readers and a final review. No model calls are made.

Node.js 24.11+ · Python 3.10–3.13 (Google ADK 3.11+)

| 框架步骤 · Stage | 安装 · Install | 预览 · Preview |
| --- | --- | --- |
| [LangGraph node](langgraph_pair.py) | `python -m pip install langgraph==1.2.24` | `python examples/frameworks/langgraph_pair.py` |
| [CrewAI Flow](crewai_pair.py) | `python -m pip install crewai==1.15.44` | `python examples/frameworks/crewai_pair.py` |
| [AutoGen AgentChat](autogen_pair.py) | `python -m pip install autogen-agentchat==0.7.5` | `python examples/frameworks/autogen_pair.py` |
| [Google ADK agent](adk_pair.py) | `python -m pip install google-adk==2.15.1` | `python examples/frameworks/adk_pair.py` |

## 授权后执行 · Run after approval

框架不会自动接管请求。把下面的函数放在本目录，按需替换 `run_stage` 的导入。宿主提供异步授权函数 `approve(task, plan)`，向用户展示材料及调用上限，明确获准后才返回 `True`。实际执行会使用本机已登录的 Codex 额度。

Integration is explicit. Place this code beside the examples and import the desired `run_stage`. The host supplies an async `approve(task, plan)` callback that shows the user the inputs and call limit and returns `True` only after approval. Execution uses the signed-in Codex account.

```python
from langgraph_pair import run_stage
from pair_demo import PairFlow, TASK

async def review(task, approve):
    async def job():
        async with PairFlow("orders-v1", patient=True) as flow:
            plan = await flow.preview(task)
            if await approve(task, plan) is not True:
                raise PermissionError("Review declined")
            receipt = await flow.run(task, expected=plan, max_turns=plan["plannedTurns"])
            if not receipt["deliverable"]:
                raise RuntimeError("Inspect the receipt before resubmitting")
            return receipt["final"]

    return await run_stage(job)

# In your async application: await review(TASK, approve)
```

同一权限范围内复用工作区。只改 `summary` 可复用已验收的两侧，改 `shared` 会让两侧重新核算。[路由与预算](../../packages/codex/README.md)

Keep a stable workspace per permission scope. A `summary` change can reuse both approved readers. A `shared` rule change invalidates both. [Routing and budgets](../../packages/codex/README.en.md)
