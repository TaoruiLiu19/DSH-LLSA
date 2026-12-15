"""Offline CLI regressions. Run real framework integrations separately with --sdk."""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import pair_demo


HOSTS = {"adk": "google-adk", "autogen": "autogen-agentchat",
         "crewai": "crewai", "langgraph": "langgraph", "langchain": "langchain-core"}


class ExampleTests(unittest.TestCase):
    def invoke(self, host, *args):
        # Test an interpreter with no SDKs regardless of the user's site packages.
        script = Path(__file__).with_name(host + "_pair.py")
        env = dict(os.environ, PYTHONPATH="", CODEX_LEANLINK_WORKSPACE="sample-pin")
        return subprocess.run([sys.executable, "-B", "-S", str(script), *args],
                              capture_output=True, text=True, timeout=15, env=env)

    def test_local_preview_is_real_and_never_claims_sdk_execution(self):
        for host, package in HOSTS.items():
            for args in ((), ("--offline",)):
                with self.subTest(host=host, args=args):
                    result = self.invoke(host, *args)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn("SDK NOT RUN", result.stderr)
                    plan = json.loads(result.stdout)
                    self.assertIs(plan["sdkExecuted"], False)
                    self.assertNotIn("sdkVersion", plan)
                    self.assertEqual(plan["framework"], package)
                    self.assertEqual(plan["status"], "preview")
                    self.assertEqual(plan["workspace"], "sample-pin")
                    self.assertEqual(plan["plannedTurns"], 3)
                    self.assertEqual(plan["newTurns"], 0)
                    self.assertRegex(plan["digest"], "^[0-9a-f]{64}$")
                    self.assertIn("--offline" if args else "package missing", plan["reason"])

    def test_strict_mode_fails_without_the_selected_sdk(self):
        for host in HOSTS:
            with self.subTest(host=host):
                result = self.invoke(host, "--sdk")
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("SDK NOT RUN", result.stderr)
                self.assertIn("--offline", result.stderr)

    def test_startup_timeout_stops_worker_before_returning_to_local_mode(self):
        with TemporaryDirectory() as directory, patch("pair_demo.subprocess.Popen") as spawn:
            child = spawn.return_value
            child.wait.side_effect = [subprocess.TimeoutExpired("worker", 5), -1]
            child.poll.return_value = -1
            self.assertIsNone(pair_demo.sdk_preview(Path(directory)))
            child.kill.assert_called_once()

    def test_no_automatic_retry_after_sdk_stage_starts(self):
        with TemporaryDirectory() as directory, patch("pair_demo.subprocess.Popen") as spawn:
            home = Path(directory)
            (home / "started").touch()
            child = spawn.return_value
            child.wait.side_effect = [subprocess.TimeoutExpired("worker", 5), 1]
            child.returncode = child.poll.return_value = 1
            with self.assertRaisesRegex(SystemExit, "SDK preview failed"):
                pair_demo.sdk_preview(home)
            child.kill.assert_not_called()

    def test_unverified_result_cannot_be_reported_as_sdk_success(self):
        async def skipped(preview):
            return '{"status":"preview","plannedTurns":3,"newTurns":0}'

        with TemporaryDirectory() as directory:
            home = Path(directory)
            with self.assertRaisesRegex(RuntimeError, "original preview"):
                # No callback ran, so this negative case needs no event loop.
                pair_demo.check(skipped, home).send(None)
            self.assertFalse((home / "verified.json").exists())

    def test_loop_failure_is_explicit_and_strict_mode_never_falls_back(self):
        for args in ([], ["--sdk"]):
            with self.subTest(args=args), patch.object(sys, "argv", ["demo", *args]), \
                    patch("pair_demo.version", return_value="unreachable"), \
                    patch("pair_demo.sdk_preview", return_value=None), \
                    contextlib.redirect_stdout(io.StringIO()) as out, \
                    contextlib.redirect_stderr(io.StringIO()) as err:
                if args:
                    with self.assertRaisesRegex(SystemExit, "asyncio could not start"):
                        pair_demo.demo(None, "missing")
                    self.assertEqual(out.getvalue(), "")
                else:
                    pair_demo.demo(None, "missing")
                    self.assertIn("SDK NOT RUN", err.getvalue())
                    self.assertIs(json.loads(out.getvalue())["sdkExecuted"], False)


if __name__ == "__main__":
    unittest.main()
