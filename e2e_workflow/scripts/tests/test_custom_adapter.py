#!/usr/bin/env python3
"""CPU-only contract test for the scriptable workload adapter."""

from __future__ import annotations

import json
import os
import pathlib
import subprocess
import tempfile
import textwrap
import unittest


HERE = pathlib.Path(__file__).resolve().parents[1]
BENCH = HERE / "bench_e2e.sh"


class TestCustomAdapter(unittest.TestCase):
    def test_measured_quality_pass_is_translated_to_canonical_jsonl(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            workload = root / "workload.sh"
            workload.write_text(
                textwrap.dedent(
                    """\
                    #!/usr/bin/env bash
                    set -euo pipefail
                    test "$FROZEN_SETTING" = expected
                    test "$OVERLAY_PYTHONPATH" = /candidate/overlay
                    mkdir -p "$RESULT_DIR"
                    python3 - "$RESULT_DIR/${RESULT_FILENAME}.json" <<'PY'
                    import json, pathlib, sys
                    pathlib.Path(sys.argv[1]).write_text(json.dumps({
                        "output_throughput": 1.25,
                        "quality_gate": {"passed": True},
                    }))
                    PY
                    """
                ),
                encoding="utf-8",
            )
            workload.chmod(0o755)
            recipe_env = root / "recipe.nul"
            recipe_env.write_bytes(b"FROZEN_SETTING=expected\0")
            out = root / "out"
            env = dict(os.environ)
            env.update({
                "BACKEND": "custom",
                "BENCH_CLIENT": "native",
                "CUSTOM_BENCH_SCRIPT": str(workload),
                "RECIPE_ENV_FILE": str(recipe_env),
                "OVERLAY_PYTHONPATH": "/candidate/overlay",
                "OUT_DIR": str(out),
                "MODEL": "/models/fake",
                "REPEATS": "1",
                "REUSE_SERVER": "0",
                "SERVING_GPU_LOCK_DISABLE": "1",
                "GEAK_REPEAT_MODE": "legacy",
                "BENCH_OUTER_WARMUP_FULL_ROUND": "0",
                "CONC": "1",
                "NUM_PROMPTS": "1",
                "PROFILE": "0",
            })
            proc = subprocess.run(
                ["bash", str(BENCH)],
                cwd=root,
                env=env,
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                timeout=30,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout)
            summary = json.loads((out / "bench_summary.json").read_text())
            self.assertEqual(summary["throughput_tok_s_median"], 1.25)
            rows = [json.loads(line) for line in (out / "bench_runs.jsonl").read_text().splitlines()]
            self.assertEqual([row["output_throughput"] for row in rows], [1.25])
            self.assertTrue(rows[0]["quality_gate"]["passed"])


if __name__ == "__main__":
    unittest.main()
