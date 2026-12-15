"""Zero-inference CLI shared by the four standalone framework examples."""
import argparse
import asyncio
from importlib.metadata import PackageNotFoundError, version
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages/codex/leanlink"))
from pair_flow import PairFlow, SyncPairFlow


WORKSPACE = os.environ.get("CODEX_LEANLINK_WORKSPACE", "orders-demo")
TASK = {
    "shared": "Count only confirmed units.",
    "left": "Sum supply. 12 confirmed, 4 pending.",
    "right": "Sum demand. 15 confirmed, 3 pending.",
    "summary": "Report the shortage, max(demand - supply, 0).",
}


def validate(plan):
    if plan["status"] != "preview" or plan["plannedTurns"] != 3 or plan["newTurns"] != 0:
        raise RuntimeError("Expected an empty archive and no inference")
    return plan


async def check(run_stage, home):
    # Written before importing any SDK. Never fall back once this stage starts.
    (home / "started").touch(exist_ok=False)
    expected = None
    calls = 0

    async def preview():
        nonlocal expected, calls
        calls += 1
        if calls != 1:
            raise RuntimeError("Duplicate preview")
        async with PairFlow(WORKSPACE, home=home) as flow:
            plan = await flow.preview(TASK)
        expected = json.dumps(validate(plan))
        return expected

    result = await run_stage(preview)
    if calls != 1 or expected is None or result != expected:
        raise RuntimeError("The host did not return the original preview")
    with (home / "verified.json").open("x", encoding="utf8") as receipt:
        receipt.write(result)


def sdk_preview(home):
    # A timeout inside asyncio cannot protect loop construction itself.
    # Keep the SDK profile and the startup watchdog outside that loop.
    env = dict(
        os.environ, HOME=str(home), CREWAI_STORAGE_DIR=str(home), CREWAI_TESTING="true",
        CREWAI_DISABLE_TELEMETRY="true", CREWAI_DISABLE_VERSION_CHECK="true",
        CREWAI_TRACING_ENABLED="false", PYTHON_DOTENV_DISABLED="1",
        OTEL_SDK_DISABLED="true", AUTOGEN_DISABLE_RUNTIME_TRACING="true",
        ADK_EXPERIMENTAL_TELEMETRY="false", DO_NOT_TRACK="1",
        LANGCHAIN_TRACING_V2="false", LANGSMITH_TRACING="false",
    )
    cmd = [sys.executable, "-B", sys.argv[0], "--_sdk-worker", str(home)]
    child = subprocess.Popen(cmd, env=env, stdin=subprocess.DEVNULL, stdout=sys.stderr)
    try:
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            if not (home / "started").exists():
                child.kill()
                child.wait(timeout=5)
                if not (home / "started").exists():
                    return None
            child.wait(timeout=60)
    except subprocess.TimeoutExpired:
        raise SystemExit("SDK preview timed out. No automatic retry.") from None
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=5)
    if child.returncode == 3 and not (home / "started").exists():
        return None
    if child.returncode:
        raise SystemExit("SDK preview failed. Check the error above or run --offline.")
    return validate(json.loads((home / "verified.json").read_text(encoding="utf8")))


def demo(run_stage, package):
    if len(sys.argv) == 3 and sys.argv[1] == "--_sdk-worker":
        home = Path(sys.argv[2])
        job = check(run_stage, home)
        try:
            asyncio.run(job)
        except OSError:
            if (home / "started").exists():
                raise
            job.close()
            raise SystemExit(3) from None
        return

    parser = argparse.ArgumentParser(
        description=f"Preview with {package} when available. No model calls.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--offline", action="store_true",
                      help="Use only the local synchronous LeanLink bridge. Skip the SDK.")
    mode.add_argument("--sdk", action="store_true",
                      help="Require a verified SDK round trip. Never fall back.")
    args = parser.parse_args()

    with TemporaryDirectory(prefix="leanlink-demo-") as directory:
        home = Path(directory)
        reason = "requested --offline"
        if not args.offline:
            try:
                installed = version(package)
            except PackageNotFoundError:
                reason = f"package missing. See examples/frameworks/README.md for {package} installation"
            else:
                plan = sdk_preview(home)
                if plan is not None:
                    print(json.dumps(dict(plan, framework=package, sdkExecuted=True, sdkVersion=installed)))
                    return
                reason = "asyncio could not start before SDK import"
        notice = f"{package} SDK NOT RUN ({reason})"
        if args.sdk:
            raise SystemExit(notice + ". Use --offline for a LeanLink-only preview.")
        print(notice + ". Showing the local LeanLink preview only.", file=sys.stderr)
        with SyncPairFlow(WORKSPACE, home=home) as flow:
            plan = validate(flow.preview(TASK))
        print(json.dumps(dict(plan, framework=package, sdkExecuted=False, reason=reason)))
