"""Optional async bridge for two independent Codex readers and a final review.

Pass scheduling flags from trusted host code. An untracked request runs the
caller's original workflow without creating a process or touching the archive.
Use one instance per concurrent worker and a stable workspace per task family.
"""
import asyncio
import json
import os
from pathlib import Path
import re
import subprocess


def pair_route(*, recurring=False, verified_cache=False, fresh=False, require_archive=False):
    if any(type(x) is not bool for x in (recurring, verified_cache, fresh, require_archive)):
        raise TypeError("Routing flags must be bool")
    if fresh and require_archive:
        raise ValueError("Use a new explicit job for a fresh archived review")
    if require_archive:
        return "archive"
    return "archive" if recurring and not fresh and not verified_cache else "native"


class PairFlow:
    def __init__(self, workspace, *, home=None, local_wal=False, node="node", patient=False):
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", workspace):
            raise ValueError("Invalid workspace ID")
        if type(local_wal) is not bool:
            raise TypeError("local_wal must be bool")
        if type(patient) is not bool:
            raise TypeError("patient must be bool")
        self.workspace = workspace
        self._node = node
        self._home = home
        self._wal = local_wal
        self._patient = patient
        self._lock = asyncio.Lock()
        self._worker = None
        self._closed = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        await self.close()

    async def close(self):
        async with self._lock:
            self._closed = True
            if self._worker is not None:
                self._worker.stdin.close()
                await self._worker.wait()
                self._worker = None

    async def _send(self, message):
        data = json.dumps(message, ensure_ascii=False, allow_nan=False).encode("utf8") + b"\n"
        async with self._lock:
            if self._closed:
                raise RuntimeError("Closed review channel. Check the receipt before resubmitting.")
            if self._worker is None:
                env = os.environ.copy()
                if self._home is not None:
                    env["CODEX_LEANLINK_HOME"] = os.path.abspath(self._home)
                if self._wal:
                    env["CODEX_LEANLINK_LOCAL_WAL"] = "1"
                self._worker = await asyncio.create_subprocess_exec(
                    self._node, str(Path(__file__).with_name("flow.mjs")), "--stdio", self.workspace,
                    *(("--patient",) if self._patient else ()),
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                    env=env, limit=2**20, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            p = self._worker
            try:
                p.stdin.write(data)
                await p.stdin.drain()
                line = await p.stdout.readline()
                if not line:
                    raise RuntimeError("No receipt. Inspect the job before resubmitting.")
                result = json.loads(line)
            except BaseException:
                # Never consume a late reply as the next request's response.
                self._closed = True
                p.stdin.close()
                raise
            if "error" in result:
                raise RuntimeError(result["error"])
            return result

    async def preview(self, task, *, max_turns=3):
        return await self._send(dict(action="preview", input=task, maxTurns=max_turns))

    async def run(self, task, *, max_turns, expected=None):
        if type(max_turns) is not int or max_turns not in range(4):
            raise ValueError("Explicit turn budget must be 0 to 3")
        msg = dict(action="run", input=task, maxTurns=max_turns)
        if expected is not None:
            msg["expected"] = expected
        return await self._send(msg)

    async def dispatch(self, task, *, native, max_turns, native_parallel=False, **policy):
        """The budget limits only managed calls. The host owns its native path."""
        if self._closed:
            raise RuntimeError("Closed review channel")
        if type(native_parallel) is not bool or not callable(native):
            raise TypeError("Supply a native callback and Boolean native_parallel")
        route = pair_route(**policy)
        if route == "native":
            return await native()
        expected = await self.preview(task, max_turns=max_turns)
        if (native_parallel and not policy.get("require_archive") and max_turns == 3
                and expected["plannedTurns"] >= 2):
            return await native()
        receipt = await self.run(task, max_turns=max_turns, expected=expected)
        if not receipt.get("deliverable"):
            raise RuntimeError("No approved result for " + receipt["run"] + ". Check local history.")
        return receipt["final"]
