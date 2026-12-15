"""Optional sync and async bridge for two independent Codex readers and a final review.

Pass scheduling flags from trusted host code. An untracked request runs the
caller's original workflow without creating a process or touching the archive.
Use one instance per concurrent worker and a stable workspace per task family.
"""
import asyncio
from concurrent.futures import Future, wait
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import time


def pair_route(*, recurring=False, verified_cache=False, fresh=False, require_archive=False, require_pair=False):
    if any(type(x) is not bool for x in (recurring, verified_cache, fresh, require_archive, require_pair)):
        raise TypeError("Routing flags must be bool")
    if fresh and (require_archive or require_pair):
        raise ValueError("Use a new explicit job for a fresh archived review")
    if require_archive or require_pair:
        return "archive"
    return "archive" if recurring and not fresh and not verified_cache else "native"


class _Bridge:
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
        self._io = threading.Lock()
        self._worker = None
        self._closed = False

    def _spawn(self):
        env = os.environ.copy()
        if self._home is not None:
            env["CODEX_LEANLINK_HOME"] = os.path.abspath(self._home)
        if self._wal:
            env["CODEX_LEANLINK_LOCAL_WAL"] = "1"
        command = [self._node, str(Path(__file__).with_name("flow.mjs")), "--stdio", self.workspace]
        if self._patient:
            command.append("--patient")
        return subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                env=env, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))

    def _timeout(self, message):
        # Match reviewer.mjs deadlines even when the two readers run serially.
        turns = message["maxTurns"] if message["action"] == "run" else 0
        return 30 + turns * (210 if self._patient else 110)

    @staticmethod
    def _transfer(worker, data, reply):
        try:
            worker.stdin.write(data)
            worker.stdin.flush()
            line = worker.stdout.readline(2**20 + 1)
            if not line.endswith(b"\n"):
                raise RuntimeError("No complete receipt. Inspect the job before resubmitting.")
            result = json.loads(line)
            if not isinstance(result, dict):
                raise RuntimeError("Invalid receipt. Inspect the job before resubmitting.")
            reply.set_result(result)
        except BaseException as exc:
            reply.set_exception(exc)

    def _stop(self, pending=None):
        worker, self._worker = self._worker, None
        if worker is None:
            return
        if pending is None:
            worker.stdin.close()
            try:
                worker.wait(timeout=3)
            except subprocess.TimeoutExpired:
                pass
        if worker.poll() is None:
            worker.kill()
            worker.wait(timeout=3)
        if pending and pending.is_alive():
            pending.join(timeout=1)
            if pending.is_alive():
                # A blocked pipe owns the stream lock. Never wait on it here.
                return
        worker.stdin.close()
        worker.stdout.close()

    def _close(self):
        self._closed = True
        if not self._io.acquire(timeout=5):
            raise TimeoutError("Closing review channel. Inspect the job before resubmitting.")
        try:
            self._stop()
        finally:
            self._io.release()

    def _exchange(self, message):
        data = json.dumps(message, ensure_ascii=False, allow_nan=False).encode("utf8") + b"\n"
        with self._io:
            if self._closed:
                raise RuntimeError("Closed review channel. Check the receipt before resubmitting.")
            if self._worker is None:
                self._worker = self._spawn()
            # A pipe can block on either write or read. Keep both off the caller
            # and poll so Ctrl+C and concurrent close work on Windows too.
            reply = Future()
            thread = threading.Thread(target=self._transfer, args=(self._worker, data, reply), daemon=True)
            try:
                if self._closed:
                    raise RuntimeError("Closed review channel")
                deadline = time.monotonic() + self._timeout(message)
                thread.start()
                while True:
                    if self._closed:
                        raise RuntimeError("Closed review channel. Check the receipt before resubmitting.")
                    left = deadline - time.monotonic()
                    if left <= 0:
                        raise TimeoutError("No timely receipt. Inspect the job before resubmitting.")
                    if wait((reply,), timeout=min(0.2, left)).done:
                        result = reply.result()
                        break
            except BaseException:
                # Never consume a late reply as the next request's response.
                self._closed = True
                self._stop(thread)
                raise
            if "error" in result:
                raise RuntimeError(result["error"])
            return result

    def preview(self, task, *, max_turns=3):
        return self._send(dict(action="preview", input=task, maxTurns=max_turns))

    def estimate(self, task, *, max_turns=3, recurring=False, verified_cache=False,
                 fresh=False, require_archive=False, require_pair=False):
        """Inspect local reuse and estimated input + output tokens. No inference."""
        _budget(max_turns)
        pair_route(recurring=recurring, verified_cache=verified_cache, fresh=fresh,
                   require_archive=require_archive, require_pair=require_pair)
        policy = dict(recurring=recurring, verifiedCache=verified_cache, fresh=fresh,
                      requireArchive=require_archive, requirePair=require_pair)
        return self._send(dict(action="estimate", input=task, maxTurns=max_turns, policy=policy))

    def run(self, task, *, max_turns, expected=None):
        _budget(max_turns)
        msg = dict(action="run", input=task, maxTurns=max_turns)
        if expected is not None:
            msg["expected"] = expected
        return self._send(msg)

    def _plan(self, task, native, max_turns, native_parallel, auto_cost, policy):
        if self._closed:
            raise RuntimeError("Closed review channel")
        if type(native_parallel) is not bool or type(auto_cost) is not bool or not callable(native):
            raise TypeError("Supply a native callback and Boolean native_parallel")
        if auto_cost:
            _budget(max_turns)
        if pair_route(**policy) == "native":
            if auto_cost and not max_turns:
                raise RuntimeError("TURN_LIMIT")
            return None
        if auto_cost:
            return self.estimate(task, max_turns=max_turns, **policy)
        return self.preview(task, max_turns=max_turns)


def _budget(max_turns):
    if type(max_turns) is not int or max_turns not in range(4):
        raise ValueError("Explicit turn budget must be 0 to 3")


def _use_native(expected, max_turns, native_parallel, auto_cost, policy):
    if auto_cost:
        route = expected["cost"]["route"]
        if route == "blocked":
            raise RuntimeError("TURN_LIMIT")
        if route not in ("native", "archive"):
            raise RuntimeError("Invalid plan")
        return route == "native"
    return (native_parallel and not policy.get("require_archive")
            and not policy.get("require_pair") and max_turns == 3
            and expected["plannedTurns"] >= 2)


def _approved(receipt):
    if not receipt.get("deliverable"):
        raise RuntimeError("No approved result for " + receipt["run"] + ". Check local history.")
    return receipt["final"]


class SyncPairFlow(_Bridge):
    """Blocking interface for hosts without an event loop. Use a synchronous native callback."""

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self):
        self._close()

    def _send(self, message):
        return self._exchange(message)

    def dispatch(self, task, *, native, max_turns, native_parallel=False, auto_cost=False, **policy):
        expected = self._plan(task, native, max_turns, native_parallel, auto_cost, policy)
        if expected is None or _use_native(expected, max_turns, native_parallel, auto_cost, policy):
            return native()
        return _approved(self.run(task, max_turns=max_turns, expected=expected))


class PairFlow(_Bridge):
    """Async interface. The host owns its native path and supplies an async callback."""

    def __init__(self, workspace, *, home=None, local_wal=False, node="node", patient=False):
        super().__init__(workspace, home=home, local_wal=local_wal, node=node, patient=patient)
        self._lock = asyncio.Lock()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        await self.close()

    async def close(self):
        self._closed = True
        await asyncio.to_thread(self._close)

    async def _send(self, message):
        async with self._lock:
            try:
                return await asyncio.to_thread(self._exchange, message)
            except asyncio.CancelledError:
                await self.close()
                raise

    # Keep coroutine functions (and deferred validation) visible to host frameworks.
    async def preview(self, task, *, max_turns=3):
        return await super().preview(task, max_turns=max_turns)

    async def estimate(self, task, *, max_turns=3, recurring=False, verified_cache=False,
                       fresh=False, require_archive=False, require_pair=False):
        """Inspect local reuse and estimated input + output tokens. No inference."""
        return await super().estimate(task, max_turns=max_turns, recurring=recurring,
                                      verified_cache=verified_cache, fresh=fresh,
                                      require_archive=require_archive, require_pair=require_pair)

    async def run(self, task, *, max_turns, expected=None):
        return await super().run(task, max_turns=max_turns, expected=expected)

    async def dispatch(self, task, *, native, max_turns, native_parallel=False, auto_cost=False, **policy):
        """For auto_cost, native must be a comparable single-turn callback."""
        plan = self._plan(task, native, max_turns, native_parallel, auto_cost, policy)
        if plan is None:
            return await native()
        expected = await plan
        if _use_native(expected, max_turns, native_parallel, auto_cost, policy):
            return await native()
        return _approved(await self.run(task, max_turns=max_turns, expected=expected))
