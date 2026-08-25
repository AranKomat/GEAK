#!/usr/bin/env python3
"""Focused tests for run_e2e.py's Codex provider boundary.

These tests use a tiny executable as a fake ``node`` binary. They exercise the
real args/result-file protocol without Codex credentials, network, or a GPU.
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import shutil
import signal
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

_HERE = Path(__file__).resolve().parent


def _load():
    spec = importlib.util.spec_from_file_location(
        "run_e2e_codex_provider_probe", _HERE / "run_e2e.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


rx = _load()


_FAKE_NODE = r'''#!__PYTHON__
import argparse
import json
import os
import sys
import time

p = argparse.ArgumentParser()
p.add_argument("runtime")
p.add_argument("--script", required=True)
p.add_argument("--args-file", required=True)
p.add_argument("--result-file", required=True)
p.add_argument("--cwd", required=True)
p.add_argument("--timeout-s", required=True)
ns = p.parse_args()
behavior = os.environ.get("FAKE_NODE_BEHAVIOR", "success")
if behavior == "failure":
    print("fake-runtime-actionable-error", file=sys.stderr)
    raise SystemExit(7)
if behavior == "sleep":
    print("fake-runtime-waiting", file=sys.stderr)
    time.sleep(60)
payload = json.load(open(ns.args_file, encoding="utf-8"))
if behavior == "nonobject":
    result = ["not", "an", "object"]
else:
    result = {
        "eval_dir": payload.get("eval_dir"),
        "seen_args": payload,
        "seen_script": ns.script,
        "seen_cwd": ns.cwd,
        "seen_timeout": ns.timeout_s,
        "seen_runtime": ns.runtime,
        "seen_launcher_pid": os.environ.get("GEAK_CODEX_LAUNCHER_PID"),
    }
with open(ns.result_file, "w", encoding="utf-8") as f:
    json.dump(result, f)
print("fake-runtime-phase-log", file=sys.stderr)
'''


class CodexProviderTests(unittest.TestCase):
    def setUp(self):
        self.tmp_ctx = tempfile.TemporaryDirectory()
        self.tmp = Path(self.tmp_ctx.name)
        self.addCleanup(self.tmp_ctx.cleanup)
        self.saved_env = os.environ.copy()
        self.addCleanup(self._restore_env)

        self.fake_node = self.tmp / "fake-node"
        self.fake_node.write_text(
            _FAKE_NODE.replace("__PYTHON__", sys.executable), encoding="utf-8"
        )
        self.fake_node.chmod(0o755)
        self.fake_runtime = self.tmp / "codex_workflow_runtime.mjs"
        self.fake_runtime.write_text("// fake entrypoint\n", encoding="utf-8")
        os.environ["GEAK_NODE_BIN"] = str(self.fake_node)
        self.runtime_patch = mock.patch.object(
            rx, "CODEX_WORKFLOW_RUNTIME", self.fake_runtime
        )
        self.runtime_patch.start()
        self.addCleanup(self.runtime_patch.stop)

    def _restore_env(self):
        os.environ.clear()
        os.environ.update(self.saved_env)

    def _handoff(self) -> tuple[Path, Path]:
        exp_root = self.tmp / "exp" / "geak"
        exp_root.mkdir(parents=True, exist_ok=True)
        handoff = self.tmp / "handoff.json"
        handoff.write_text(
            json.dumps({
                "schema_version": 2,
                "model_path": "/models/fake",
                "framework": "vllm",
                "tp": 1,
                "workload": {"isl": 16, "osl": 8, "conc": 1},
                "exp_root": str(exp_root),
                "eval_dir": str(exp_root / "e2e_test"),
            }),
            encoding="utf-8",
        )
        return handoff, self.tmp / "result.json"

    def test_provider_defaults_to_claude_and_rejects_typos(self):
        os.environ.pop("GEAK_AGENT_PROVIDER", None)
        self.assertEqual(rx.resolve_agent_provider(), "claude")
        os.environ["GEAK_AGENT_PROVIDER"] = " CoDeX "
        self.assertEqual(rx.resolve_agent_provider(), "codex")
        with self.assertRaisesRegex(ValueError, "expected one of claude\\|codex"):
            rx.resolve_agent_provider("codxe")
        with self.assertRaisesRegex(ValueError, "GEAK_AGENT_PROVIDER=''"):
            rx.resolve_agent_provider("")

    def test_fake_node_receives_exact_file_protocol_and_mapped_args(self):
        eval_dir = self.tmp / "eval"
        mapped = {"eval_dir": str(eval_dir), "backend": "vllm", "tp": 2}
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            result = rx._invoke_via_codex_runtime(mapped, 91)
        self.assertEqual(result["seen_args"], rx._codex_runtime_args(mapped))
        self.assertEqual(result["seen_script"], str(rx.E2E_SCRIPT))
        self.assertEqual(result["seen_cwd"], str(eval_dir.resolve()))
        self.assertEqual(result["seen_timeout"], "91")
        self.assertEqual(result["seen_runtime"], str(self.fake_runtime))
        self.assertEqual(result["seen_launcher_pid"], str(os.getpid()))
        self.assertIn("fake-runtime-phase-log", stderr.getvalue())

    def test_codex_workspace_rejects_broad_or_disjoint_handoff_paths(self):
        with self.assertRaisesRegex(ValueError, "workspace is too broad"):
            rx._codex_agent_workspace({"eval_dir": str(Path.home())}, self.tmp)
        with self.assertRaisesRegex(ValueError, "must be contained by exp_root"):
            rx._codex_agent_workspace(
                {
                    "exp_root": str(self.tmp / "one"),
                    "eval_dir": str(self.tmp / "two" / "eval"),
                },
                self.tmp,
            )

    def test_codex_runtime_canonicalizes_relative_artifact_roots_once(self):
        old_cwd = Path.cwd()
        try:
            os.chdir(self.tmp)
            runtime_args = rx._codex_runtime_args({
                "exp_root": "artifacts",
                "eval_dir": "artifacts/eval",
                "workflow_dir": "checkout/e2e_workflow",
                "backend": "vllm",
            })
        finally:
            os.chdir(old_cwd)
        self.assertEqual(runtime_args["exp_root"], str((self.tmp / "artifacts").resolve()))
        self.assertEqual(
            runtime_args["eval_dir"],
            str((self.tmp / "artifacts" / "eval").resolve()),
        )
        self.assertEqual(
            runtime_args["kb_artifacts_dir"],
            str((self.tmp / "checkout" / "kb_artifacts").resolve()),
        )
        self.assertEqual(
            runtime_args["kb_store_dir"],
            str((self.tmp / "checkout" / "kb_store_local").resolve()),
        )
        self.assertEqual(runtime_args["backend"], "vllm")

    def test_codex_runtime_canonicalizes_explicit_knowledge_roots(self):
        old_cwd = Path.cwd()
        try:
            os.chdir(self.tmp)
            runtime_args = rx._codex_runtime_args({
                "workflow_dir": "checkout/e2e_workflow",
                "kb_artifacts_dir": "state/../shared/kb_artifacts",
                "kb_store_dir": "state/../shared/kb_store",
            })
        finally:
            os.chdir(old_cwd)
        self.assertEqual(
            runtime_args["kb_artifacts_dir"],
            str((self.tmp / "shared" / "kb_artifacts").resolve()),
        )
        self.assertEqual(
            runtime_args["kb_store_dir"],
            str((self.tmp / "shared" / "kb_store").resolve()),
        )

    @unittest.skipUnless(shutil.which("node"), "Node.js is required for Codex mode")
    def test_python_boundary_drives_the_real_node_runtime_offline(self):
        """Exercise run_e2e.py -> Node host with a fake subscription CLI."""
        workflow = self.tmp / "boundary_workflow.js"
        workflow.write_text(
            "phase('Boundary');\n"
            "return {eval_dir: args.eval_dir, echoed: args.echoed};\n",
            encoding="utf-8",
        )
        fake_codex = self.tmp / "fake-codex"
        fake_codex.write_text(
            f"#!{sys.executable}\n"
            "import sys\n"
            "argv = sys.argv[1:]\n"
            "if argv == ['exec', '--help']:\n"
            "    print('--config --ephemeral --ignore-user-config --ignore-rules '"
            "          '--output-schema --output-last-message --skip-git-repo-check')\n"
            "elif argv == ['login', 'status']:\n"
            "    print('Logged in using ChatGPT')\n"
            "else:\n"
            "    print('unexpected fake Codex invocation', file=sys.stderr)\n"
            "    raise SystemExit(9)\n",
            encoding="utf-8",
        )
        fake_codex.chmod(0o755)
        os.environ["GEAK_NODE_BIN"] = shutil.which("node") or "node"
        os.environ["GEAK_CODEX_BIN"] = str(fake_codex)
        os.environ["OPENAI_API_KEY"] = "must-not-change-the-auth-mode"

        with mock.patch.object(
            rx, "CODEX_WORKFLOW_RUNTIME", _HERE / "codex_workflow_runtime.mjs"
        ), mock.patch.object(rx, "E2E_SCRIPT", workflow), \
             contextlib.redirect_stderr(io.StringIO()):
            result = rx._invoke_via_codex_runtime(
                {
                    "eval_dir": str(self.tmp / "eval"),
                    "workflow_dir": str(self.tmp / "checkout" / "e2e_workflow"),
                    "echoed": "through-node",
                },
                10,
            )
        self.assertEqual(result["echoed"], "through-node")
        self.assertEqual(result["eval_dir"], str((self.tmp / "eval").resolve()))
        self.assertTrue((self.tmp / "checkout" / "kb_artifacts").is_dir())
        self.assertTrue((self.tmp / "checkout" / "kb_store_local").is_dir())

    def test_nonzero_runtime_error_keeps_actionable_stderr_tail(self):
        os.environ["FAKE_NODE_BEHAVIOR"] = "failure"
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaisesRegex(
                RuntimeError, "fake-runtime-actionable-error"
            ):
                rx._invoke_via_codex_runtime({"eval_dir": "/tmp/eval"}, 10)

    def test_non_object_runtime_result_is_a_parse_error(self):
        os.environ["FAKE_NODE_BEHAVIOR"] = "nonobject"
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(rx.WorkflowParseError):
                rx._invoke_via_codex_runtime({"eval_dir": "/tmp/eval"}, 10)

    def test_python_watchdog_terminates_a_stuck_runtime(self):
        os.environ["FAKE_NODE_BEHAVIOR"] = "sleep"
        started = time.monotonic()
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaisesRegex(TimeoutError, "exceeded its 1s budget"):
                rx._invoke_via_codex_runtime({"eval_dir": "/tmp/eval"}, 1)
        self.assertLess(time.monotonic() - started, 5.0)

    def test_invoke_workflow_routes_dict_only_to_codex(self):
        mapped = {"eval_dir": "/tmp/eval"}
        with mock.patch.object(
            rx, "_invoke_via_codex_runtime", return_value=mapped
        ) as invoke:
            self.assertEqual(
                rx.invoke_workflow(mapped, 7, provider="codex"), mapped
            )
        invoke.assert_called_once_with(mapped, 7)
        with self.assertRaisesRegex(TypeError, "mapped workflow args"):
            rx.invoke_workflow("Claude-only prompt", 7, provider="codex")

    def test_codex_dry_run_is_offline_and_reports_provider(self):
        os.environ["GEAK_AGENT_PROVIDER"] = "codex"
        handoff, result = self._handoff()
        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch.object(
            rx, "invoke_workflow", side_effect=AssertionError("must stay offline")
        ), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            rc = rx.main([str(handoff), str(result), "--dry-run"])
        self.assertEqual(rc, 0)
        plan = json.loads(stdout.getvalue())
        self.assertEqual(plan["agent_provider"], "codex")
        self.assertIsNone(plan["prompt"])
        self.assertEqual(
            plan["codex_workflow_runtime"], str(self.fake_runtime)
        )
        self.assertFalse(result.exists())

    def test_main_passes_mapped_args_directly_for_codex(self):
        os.environ["GEAK_AGENT_PROVIDER"] = "codex"
        handoff, result_path = self._handoff()
        seen = {}

        def fake_invoke(workflow_input, timeout_s, eval_dir, *, provider):
            seen.update(
                workflow_input=workflow_input,
                timeout_s=timeout_s,
                eval_dir=eval_dir,
                provider=provider,
            )
            return {"eval_dir": eval_dir, "validation_status": "failed"}

        old_term = signal.getsignal(signal.SIGTERM)
        try:
            with mock.patch.object(rx, "invoke_workflow", side_effect=fake_invoke), \
                 mock.patch.object(rx, "normalize_result", return_value={
                     "schema_version": 2,
                     "status": "completed",
                     "eval_dir": str(self.tmp / "normalized"),
                 }), \
                 mock.patch.object(rx, "_write_kernel_journey", return_value="/tmp/kj"), \
                 contextlib.redirect_stdout(io.StringIO()), \
                 contextlib.redirect_stderr(io.StringIO()):
                rc = rx.main([str(handoff), str(result_path), "--timeout-s", "23"])
        finally:
            signal.signal(signal.SIGTERM, old_term)

        self.assertEqual(rc, 0)
        self.assertIsInstance(seen["workflow_input"], dict)
        self.assertEqual(seen["workflow_input"]["eval_dir"], seen["eval_dir"])
        self.assertEqual(seen["timeout_s"], 23)
        self.assertEqual(seen["provider"], "codex")

    def test_invalid_provider_fails_before_launch(self):
        os.environ["GEAK_AGENT_PROVIDER"] = "codxe"
        handoff, result = self._handoff()
        stderr = io.StringIO()
        with mock.patch.object(rx, "invoke_workflow") as invoke, \
             contextlib.redirect_stderr(stderr):
            rc = rx.main([str(handoff), str(result), "--dry-run"])
        self.assertEqual(rc, 2)
        invoke.assert_not_called()
        self.assertIn("invalid GEAK_AGENT_PROVIDER", stderr.getvalue())
        self.assertIn("claude|codex", stderr.getvalue())
        self.assertFalse(result.exists())


if __name__ == "__main__":
    unittest.main()
