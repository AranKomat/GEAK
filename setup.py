"""Build-time hook for GEAK — all metadata + deps live in pyproject.toml.

The only reason setup.py still exists: a PEP 621 [project] table can't express a
build-time hook, and GEAK needs one so that

    pip install git+https://github.com/AMD-AGI/GEAK

runs a best-effort bootstrap during the wheel build (clone the full repo to
$GEAK_HOME + prepare the CLI selected by GEAK_AGENT_PROVIDER). Claude remains
the default; Codex mode verifies its Node runtime and CLI prerequisites. The
logic lives in geak/bootstrap.py.

The hook fires only on a real wheel build; if pip serves a cached wheel it is
skipped, so force a rebuild with `pip install --no-cache-dir --force-reinstall`
if the clone / agent-CLI steps did not run.

Set GEAK_SKIP_BOOTSTRAP=1 to build/install the package without side effects
(CI, docker image builds, or using geak purely as a library dependency).
"""
import os
import sys

from setuptools import setup
from setuptools.command.build_py import build_py

HERE = os.path.abspath(os.path.dirname(__file__))


def run_bootstrap():
    # Best-effort: never fail the install because a network step hiccupped.
    if os.environ.get("GEAK_SKIP_BOOTSTRAP"):
        return
    try:
        sys.path.insert(0, HERE)
        from geak.bootstrap import main as bootstrap_main

        bootstrap_main()
    except Exception as exc:
        sys.stderr.write("[geak-bootstrap WARN] bootstrap step failed: %r\n" % (exc,))
        sys.stderr.write("[geak-bootstrap WARN] see the install docs for manual setup: "
                         "https://github.com/AMD-AGI/GEAK#install\n")


class BuildPyWithBootstrap(build_py):
    """Runs at wheel-build time — which for `pip install git+...` is the user's
    machine — so the clone + selected agent CLI setup happen during install."""

    def run(self):
        super().run()
        run_bootstrap()


setup(cmdclass={"build_py": BuildPyWithBootstrap})
