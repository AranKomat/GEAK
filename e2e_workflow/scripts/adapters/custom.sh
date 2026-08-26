#!/usr/bin/env bash
# Scriptable-workload adapter for bench_e2e.sh.
#
# CUSTOM_BENCH_SCRIPT owns the real server lifecycle, requests, throughput
# measurement, and quality gate.  The adapter supplies only GEAK's standard
# lifecycle shell and translates the script's report into bench_e2e's canonical
# JSONL schema.  This keeps diffusion, audio, and robotics workloads out of the
# LLM-specific sglang/vllm adapters.

adapter_default_port() { echo 39000; }

adapter_launch() {
  # bench_e2e requires a supervised server process.  The custom script starts
  # and tears down its actual service inside adapter_bench, so this sentinel is
  # deliberately inert and exists only to preserve the shared lifecycle and
  # lock contract.
  ${SERVER_LAUNCH_PREFIX:-} sleep 86400 >"$LOG" 2>&1 &
  SERVER_PID=$!
}

adapter_health() { kill -0 "$SERVER_PID" 2>/dev/null; }

_custom_env_args() {
  python3 - "${RECIPE_ENV_FILE:-}" "${EXTRA_ENV:-}" <<'PY'
import os
import pathlib
import shlex
import sys

recipe, extra = sys.argv[1:]
items = []
if recipe:
    data = pathlib.Path(recipe).read_bytes()
    items.extend(part.decode("utf-8") for part in data.split(b"\0") if part)
if extra:
    items.extend(shlex.split(extra))
for item in items:
    name, sep, _ = item.partition("=")
    if not sep or not name.replace("_", "a").isalnum() or name[0].isdigit():
        raise SystemExit(f"invalid custom benchmark environment assignment: {item!r}")
    os.write(1, item.encode("utf-8") + b"\0")
PY
}

# adapter_bench NUM_PROMPTS MAX_CONC PROFILE_FLAG
adapter_bench() {
  local _nump="$1" _maxc="$2" _profile="${3:-0}"
  local _script="${CUSTOM_BENCH_SCRIPT:-}"
  if [ -z "$_script" ] || [ ! -f "$_script" ]; then
    echo "!!! custom adapter requires an existing CUSTOM_BENCH_SCRIPT (got '$_script')" >&2
    return 2
  fi

  _CUSTOM_BENCH_CALL_INDEX=$(( ${_CUSTOM_BENCH_CALL_INDEX:-0} + 1 ))
  local _run_dir="$OUT_DIR/custom-$(printf '%03d' "$_CUSTOM_BENCH_CALL_INDEX")"
  local _result_name="custom_result"
  local _report="$_run_dir/${_result_name}.json"
  local _env_file="$_run_dir/environment.nul"
  mkdir -p "$_run_dir"
  _custom_env_args >"$_env_file" || return 2

  local -a _env_args=()
  while IFS= read -r -d '' _entry; do
    _env_args+=("$_entry")
  done <"$_env_file"

  env "${_env_args[@]}" \
    RESULT_DIR="$_run_dir" \
    RESULT_FILENAME="$_result_name" \
    PROFILE="$_profile" \
    SGLANG_TORCH_PROFILER_DIR="$PROFILE_DIR" \
    OVERLAY_PYTHONPATH="${OVERLAY_PYTHONPATH:-}" \
    GEAK_NUM_PROMPTS="$_nump" \
    GEAK_MAX_CONCURRENCY="$_maxc" \
    bash "$_script" || return 2

  python3 - "$_report" "$RESULT_JSONL" <<'PY'
import json
import math
import pathlib
import sys

report_path, jsonl_path = map(pathlib.Path, sys.argv[1:])
report = json.loads(report_path.read_text())
quality = report.get("quality_gate")
if not isinstance(quality, dict) or quality.get("passed") is not True:
    raise SystemExit("custom benchmark quality gate did not pass")
throughput = report.get("output_throughput")
if isinstance(throughput, bool) or not isinstance(throughput, (int, float)):
    raise SystemExit("custom benchmark did not report numeric output_throughput")
throughput = float(throughput)
if not math.isfinite(throughput) or throughput <= 0:
    raise SystemExit("custom benchmark output_throughput must be finite and positive")
row = {
    "output_throughput": throughput,
    "total_token_throughput": throughput,
    "median_ttft_ms": None,
    "median_tpot_ms": None,
    "quality_gate": quality,
    "custom_report": str(report_path),
}
with jsonl_path.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps(row, separators=(",", ":")) + "\n")
PY
}
