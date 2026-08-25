---
myst:
    html_meta:
        "description": "Run a GEAK v4 workflow with Claude Code by default, or use Codex through the external end-to-end interface."
        "keywords": "GEAK, run workflow, serving throughput, single kernel, Claude Code, Codex, Workflow, sglang, vLLM, deep mode, gsm8k"
---

# Run a GEAK workflow

GEAK v4 uses deterministic JS Workflows with two agent paths. Claude Code is the default and can
invoke either workflow from natural language. External end-to-end callers use
`interface/run_e2e.py`; that stable command also supports Codex when
`GEAK_AGENT_PROVIDER=codex` is set.

## Prerequisites

Before running a workflow, ensure the following are in place.

- **AMD Instinct™ MI GPU**: CDNA (gfx942 / gfx950), auto-detected.
- **ROCm 6+** with `rocminfo` / `rocm-smi`, and a profiler (`rocprof-compute` / `rocprofv3` / `rocprof`).
- **Python 3.8+**.
- **Agent runtime:** Claude Code ≥ 2.1.177 (default), or Node.js 18+ and a current Codex CLI for
  the optional external E2E provider.
- **For E2E:** a running-capable `sglang` or `vllm` and the model weights on disk.

## Get the repo and choose an agent path

Clone the GEAK repository first:

```bash
git clone https://github.com/AMD-AGI/GEAK.git && cd GEAK
```

### Claude Code (default)

Update and launch Claude Code in sandbox mode:

```bash
claude update                          # ensure Claude Code >= 2.1.177
IS_SANDBOX=1 claude --dangerously-skip-permissions
```

Sandbox mode auto-approves permissions, which the workflows need to run profiling, benchmark, and build
commands.

### Codex (external E2E provider)

Codex mode is selected on the stable `run_e2e.py` interface; it does not change the handoff or result
schema. Sign in with ChatGPT in the environment that will run GEAK:

```bash
node --version             # must be 18 or newer
codex --version
codex login
codex login status         # must report: Logged in using ChatGPT
export GEAK_AGENT_PROVIDER=codex
```

For a headless worker, use `codex login --device-auth` and keep `CODEX_HOME` persistent. API-key
authentication is not accepted for this provider. Check the mapping without auth, network, or GPU
work before starting a campaign:

```bash
python interface/run_e2e.py /path/handoff.json /path/result.json --dry-run
```

Run the same command without `--dry-run` for the live campaign. A GPU/server run needs deliberately
scoped command network and filesystem permissions; see the
[complete Codex provider and sandbox reference](../reference/run-e2e-contract.md).

## Run a workflow from Claude Code (natural language)

The path you give Claude Code (for example, `path_to_GEAK/e2e_workflow`) is mapped to the `workflow_dir` argument that the workflow requires. Replace `path_to_GEAK` with the absolute path to your cloned GEAK repository.

### End-to-end serving throughput (e2e_workflow)

```
use /absolute/path/to/GEAK/e2e_workflow to optimize inference for /models/Qwen3.5-27B-FP8, sglang, ISL/OSL=1024, conc=64, gpus 0,1,2,3
```

Profiles a running server, triages hot kernels by Amdahl (`pct_gpu_time × achievable_speedup`), pulls
levers cheapest-first (config/backend sweep → head GEMM/attention bake-off → editable-kernel milestone
loop), and overlays each accepted change back reversibly, gated on a measured throughput delta.

Output: `e2e_workflow/exp/e2e_<model>_<timestamp>/` — `final_report.md`, `architect_report.md`, `final/`
(overlay + patch + `final_launch.sh`).

### Single kernel (kernel_workflow)

```
use /absolute/path/to/GEAK/kernel_workflow to optimize /absolute/path/to/GEAK/examples/tasks/knn
use /absolute/path/to/GEAK/kernel_workflow to optimize /path/to/silu, budget 8, focus on wrapper overhead
```

Director → TechLead → specialist engineers, multi-round and budget-controlled, each patch independently
verified. Output: `kernel_workflow/exp/team_<kernel>_<timestamp>/`.

**Batch:** run multiple kernels in parallel by launching one non-interactive Claude Code process per
kernel. GPU access is serialized internally using `kernel_workflow/scripts/gpu_lock.sh`, so all
processes can safely share the same GPUs.

```bash
GEAK=/absolute/path/to/GEAK
GPU_IDS="0,1,2,3"

for KERNEL in /path/to/kernel_a /path/to/kernel_b /path/to/kernel_c; do
  IS_SANDBOX=1 claude -p \
    "use $GEAK/kernel_workflow to optimize $KERNEL, gpu_ids $GPU_IDS" \
    --dangerously-skip-permissions \
    > "$KERNEL/claude.log" 2>&1 &
done

wait
```

Each process writes its output to a per-kernel log. The `kernel_workflow` creates its experiment
directory under `kernel_workflow/exp/team_<kernel>_<timestamp>/`. The `-p` flag runs Claude Code
non-interactively (print mode); the process exits when the workflow completes.

## Depth modes (e2e)

Both default off = **default** mode; mutually exclusive, deep wins.

| Mode | Trigger | What runs |
|---|---|---|
| **default** | *(none)* | ConfigSweep + HeadKernel + Milestone. |
| **fast** | "fast mode" | HeadKernel only, parallel, time-boxed (`fast_budget_ms`, 5h). |
| **deep** | "deep mode" | ConfigSweep + HeadKernel, cross-kernel×backend lane pool, many rounds (`deep_head_budget_ms`, 24h). |

```
use /absolute/path/to/GEAK/e2e_workflow, deep mode, to optimize /models/Qwen3.5-27B-FP8 on gpus 0-7
```

## Accuracy gate (quantized kernels)

For FP8 / MXFP4, byte-parity is too strict — switch the e2e gate to task accuracy:

```
... use the gsm8k accuracy gate with limit 200 and tolerance 0.01
```

The Integrator then runs sampled gsm8k (5-shot, greedy, fixed seed) and accepts iff
`cand_em >= baseline_em - tol`.

## Related topics

- [Install GEAK](../install/install.md)
- [External orchestrator contract](../reference/run-e2e-contract.md)
- [API reference](../reference/api-reference.md)
- [Compatibility matrix](../compatibility.md)
