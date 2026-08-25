---
myst:
    html_meta:
        "description": "Install GEAK 4.0.0 with Claude Code by default or select the Codex provider for external end-to-end runs."
        "keywords": "GEAK, install, ROCm, Claude Code, Codex, Workflow, sglang, vLLM, AMD Instinct, setup"
---

# Install GEAK

GEAK 4.0.0 is distributed through a small bootstrap package, but the optimizer itself is a set of
Workflows (`e2e_workflow.js` / `kernel_workflow.js`) used from a repo checkout. Claude Code is the
default agent runtime. External end-to-end runs through `interface/run_e2e.py` can instead use Codex
when `GEAK_AGENT_PROVIDER=codex` is set. In either case, you also need a working ROCm environment
(plus a serving backend for E2E). For a first run, see
[Run a workflow](../how-to/run-agent.md).

## Prerequisites

GEAK 4.0.0 requires the following software and hardware.

| Requirement | Detail |
|---|---|
| **AMD Instinct™ MI GPU** | CDNA, gfx942 (MI300X) / gfx950 (MI350X/MI355X). Auto-detected. |
| **ROCm 6+** | `rocminfo` / `rocm-smi` must work. |
| **A profiler** | One of `rocprof-compute`, `rocprofv3`, `rocprof` (also `omniperf` or `metrix`). Auto-detected. |
| **Python 3.8+** | Tested on 3.12. |
| **Agent runtime** | Claude Code ≥ 2.1.177 (default), or Node.js 18+ plus a current Codex CLI for the optional external E2E provider. |
| **Agent authentication** | Configure Claude access for the default provider. Codex mode requires `codex login` with ChatGPT; API-key authentication is rejected by the compatibility runtime. |
| **Serving backend (E2E)** | A running-capable `sglang` or `vllm`, plus model weights on disk. |

## Set up GEAK

Clone the repository and run the setup script.

Installing GEAK installs the bootstrap package and Python dependencies, clones the GEAK repo, and
prepares the selected agent CLI. Claude is selected by default. Set `GEAK_AGENT_PROVIDER=codex`
on the install command to prepare Codex instead. By default the repo lands in `./GEAK` under the
directory you run the command from (override with `GEAK_HOME`). Pick either method — both end up the
same:

**A. One-liner** — run it in the directory where you want GEAK to live:

```bash
pip install "git+https://github.com/AMD-AGI/GEAK"
```

For Codex mode:

```bash
GEAK_AGENT_PROVIDER=codex pip install "git+https://github.com/AMD-AGI/GEAK"
```

**B. Clone first** — if you'd rather have the checkout up front (e.g. to work on a branch):

```bash
git clone https://github.com/AMD-AGI/GEAK.git
cd GEAK
pip install .
```

Use `GEAK_AGENT_PROVIDER=codex pip install .` in the clone-first flow to select Codex during
bootstrap.

### Claude Code (default)

The installer leaves PATH and Claude access configuration to you. Follow its printed next steps to
add `~/.local/bin` to PATH, then configure the authentication used by your Claude deployment. For
direct Anthropic API access:

```bash
export ANTHROPIC_API_KEY=<your-key>
```

Get a key from [console.anthropic.com](https://console.anthropic.com) if you don't have one. Add the export to your shell profile (`~/.bashrc` or `~/.profile`) to avoid setting it each session.

Launch GEAK:

```bash
IS_SANDBOX=1 claude --dangerously-skip-permissions
```

### Codex (external E2E provider)

Codex mode requires Node.js 18 or newer and a current Codex CLI. Authenticate the CLI with ChatGPT
in the same account and worker environment that will run GEAK, then select the provider:

```bash
node --version
codex --version
codex login
codex login status       # must report: Logged in using ChatGPT
export GEAK_AGENT_PROVIDER=codex
```

On a headless worker, use `codex login --device-auth` and keep its `CODEX_HOME` persistent. The
compatibility runtime rejects API-key authentication before executing workflow source. Invoke Codex
through the stable external interface:

```bash
python interface/run_e2e.py /path/handoff.json /path/result.json --dry-run
```

The dry run checks provider selection and argument mapping without authentication, network, or GPU
work. See the [complete provider and sandbox reference](../reference/run-e2e-contract.md)
before a live GPU run; command network access and any extra writable package directories must be
granted deliberately inside a trusted worker.

Nothing is compiled at clone time — the workflow `.js` files and their `roles/`, `knowledge/`, `scripts/`
are used directly. On the default Claude path, sandbox mode auto-approves the permissions the
workflows need.

## Verify the environment

Run these checks before starting a workflow. A misconfigured environment fails deep into a multi-hour run.

```bash
# Selected agent runtime
claude --version  # default provider; must be >= 2.1.177
# Or, for GEAK_AGENT_PROVIDER=codex:
node --version    # must be >= 18
codex --version
codex login status

# GPU is visible to ROCm
rocminfo | grep -E "Name:|gfx"

# At least one profiler is on PATH
command -v rocprof-compute || command -v rocprofv3 || command -v rocprof
```

Expected output:

- `claude --version` prints `2.1.177` or higher for the default provider. For Codex,
  `node --version` is 18 or higher and `codex login status` reports a ChatGPT login.
- `rocminfo` lists your GPU name and a `gfx942` or `gfx950` target.
- At least one profiler command resolves without error.

If `rocminfo` fails, your ROCm stack is not installed or not on PATH. If no profiler resolves, install `rocprof-compute` (preferred) or `rocprofv3`.

## Related topics

- [Run a workflow](../how-to/run-agent.md): start a single-kernel or end-to-end run.
- [Compatibility matrix](../compatibility.md): verified GPUs, ROCm versions, backends, and dtypes.
