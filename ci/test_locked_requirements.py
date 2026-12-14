# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""ci/requirements-dev.txt must match uv.lock (run by ci/run_tests.sh as the `ci` suite).

CI installs from the requirements file so it gets the same versions `uv sync`
gives contributors. If someone runs `uv lock` and forgets to regenerate the
file, CI would quietly test different versions again; these tests catch that.
"""
from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

try:
    import tomllib
except ModuleNotFoundError:  # Python 3.10
    import tomli as tomllib

ROOT = Path(__file__).resolve().parent.parent
REQUIREMENTS = ROOT / "ci" / "requirements-dev.txt"
EXPORT = ["uv", "export", "--frozen", "--extra", "dev", "--no-hashes", "--no-emit-project"]
REGENERATE = " ".join(EXPORT) + " -o ci/requirements-dev.txt"

_PIN = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;]+)")


def _norm(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def _pins() -> set[tuple[str, str]]:
    pins = set()
    for line in REQUIREMENTS.read_text().splitlines():
        match = _PIN.match(line)
        if match:
            pins.add((_norm(match[1]), match[2]))
    return pins


def _lock() -> dict:
    return tomllib.loads((ROOT / "uv.lock").read_text())


def test_every_pin_is_the_locked_version() -> None:
    locked = {(_norm(p["name"]), p["version"]) for p in _lock()["package"] if "version" in p}
    stale = sorted(_pins() - locked)
    assert not stale, f"pins not in uv.lock: {stale}; regenerate with: {REGENERATE}"


def test_every_dev_dependency_is_pinned() -> None:
    project = next(p for p in _lock()["package"] if p.get("source", {}).get("editable") == ".")
    wanted = {_norm(d["name"]) for d in project["optional-dependencies"]["dev"]}
    missing = sorted(wanted - {name for name, _ in _pins()})
    assert not missing, f"dev dependencies not pinned: {missing}; regenerate with: {REGENERATE}"


@pytest.mark.skipif(shutil.which("uv") is None, reason="uv not installed (CI image has only pip)")
def test_matches_uv_export() -> None:
    # Exact check where uv is available, i.e. on contributors' machines.
    exported = subprocess.run(EXPORT, cwd=ROOT, capture_output=True, text=True, check=True).stdout
    assert _strip_header(exported) == _strip_header(REQUIREMENTS.read_text()), (
        f"ci/requirements-dev.txt is out of date; regenerate with: {REGENERATE}"
    )


def _strip_header(text: str) -> list[str]:
    return [line for line in text.splitlines() if not line.startswith(("# This file", "#    uv "))]
