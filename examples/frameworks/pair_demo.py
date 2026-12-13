"""Local, zero-inference check shared by the four standalone examples."""
import asyncio
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages/codex/leanlink"))
from pair_flow import PairFlow


TASK = {
    "shared": "Count only confirmed units.",
    "left": "Sum supply. 12 confirmed, 4 pending.",
    "right": "Sum demand. 15 confirmed, 3 pending.",
    "summary": "Report the shortage, max(demand - supply, 0).",
}


async def check(run_stage, home):
    expected = None

    async def preview():
        nonlocal expected
        if expected is not None:
            raise RuntimeError("Duplicate preview")
        async with PairFlow("orders-demo", home=home) as flow:
            plan = await flow.preview(TASK)
        if plan["status"] != "preview" or plan["plannedTurns"] != 3 or plan["newTurns"] != 0:
            raise RuntimeError("Expected an empty archive and no inference")
        expected = json.dumps(plan)
        return expected

    result = await run_stage(preview)
    if expected is None or result != expected:
        raise RuntimeError("The host did not return the original preview")
    print(result)


def demo(run_stage):
    # Only the standalone CLI uses a temporary profile. SDK imports happen later.
    with TemporaryDirectory(prefix="leanlink-demo-") as home:
        os.environ.update(
            HOME=home, CREWAI_STORAGE_DIR=home, CREWAI_TESTING="true",
            CREWAI_DISABLE_TELEMETRY="true", CREWAI_DISABLE_VERSION_CHECK="true",
            CREWAI_TRACING_ENABLED="false", PYTHON_DOTENV_DISABLED="1",
            OTEL_SDK_DISABLED="true", AUTOGEN_DISABLE_RUNTIME_TRACING="true",
            ADK_EXPERIMENTAL_TELEMETRY="false", DO_NOT_TRACK="1",
            LANGCHAIN_TRACING_V2="false", LANGSMITH_TRACING="false",
        )
        asyncio.run(check(run_stage, home))
