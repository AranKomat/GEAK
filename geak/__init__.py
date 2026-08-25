"""GEAK v4 bootstrap package.

GEAK v4 is not a conventional Python library — its Workflows run from a repo
checkout through either Claude Code (the default) or the Codex compatibility
runtime selected with ``GEAK_AGENT_PROVIDER=codex``. This package exists so that

    pip install git+https://github.com/AMD-AGI/GEAK

can (a) install the Python runtime deps and (b) run a best-effort bootstrap
that clones the full repo locally and prepares the selected agent CLI.

Keep this module import-safe at build time: no third-party imports here.
"""

__version__ = "4.0.0"
