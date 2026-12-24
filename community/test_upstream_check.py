# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""community/upstream_check.py catches each way the core can drift from upstream.

Each case copies the core and the recorded manifest/overlay into a temp tree,
breaks one thing, and expects the check to name it.
"""

from __future__ import annotations

import importlib.util
import shutil
from collections.abc import Callable
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("upstream_check", HERE / "upstream_check.py")
assert _spec and _spec.loader
upstream_check = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(upstream_check)


@pytest.fixture
def tree(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    shutil.copytree(
        HERE.parent / "src" / "agentic_context",
        tmp_path / "src" / "agentic_context",
        ignore=shutil.ignore_patterns("__pycache__"),
    )
    (tmp_path / "community").mkdir()
    for name in ("upstream.json", "upstream-overlay.patch"):
        shutil.copyfile(HERE / name, tmp_path / "community" / name)
    monkeypatch.setattr(upstream_check, "ROOT", tmp_path)
    monkeypatch.setattr(upstream_check, "MANIFEST", tmp_path / "community" / "upstream.json")
    monkeypatch.setattr(
        upstream_check, "OVERLAY", tmp_path / "community" / "upstream-overlay.patch"
    )
    return tmp_path


def test_this_tree_is_upstream_plus_overlay(tree: Path) -> None:
    assert upstream_check.check() == []


def _append(path: str, text: str) -> Callable[[Path], None]:
    def edit(root: Path) -> None:
        with (root / path).open("a") as f:
            f.write(text)

    return edit


def _replace(path: str, old: str, new: str) -> Callable[[Path], None]:
    def edit(root: Path) -> None:
        target = root / path
        source = target.read_text()
        assert old in source
        target.write_text(source.replace(old, new, 1))

    return edit


@pytest.mark.parametrize(
    ("break_it", "expected"),
    [
        (
            _append("src/agentic_context/session.py", "\n# local\n"),
            "session.py: differs from upstream",
        ),
        (
            _append("src/agentic_context/community_extra.py", "x = 1\n"),
            "community_extra.py: not in upstream",
        ),
        (lambda root: (root / "src/agentic_context/lineage.py").unlink(), "lineage.py: upstream v"),
        (
            _append("src/agentic_context/__init__.py", "\n# local\n"),
            "changed beyond the recorded overlay",
        ),
        (
            _replace(
                "src/agentic_context/__init__.py",
                '"FinAdapter": "pip install httpx"',
                '"FinAdapter": "x"',
            ),
            "overlay.patch no longer matches",
        ),
    ],
    ids=[
        "edited-file",
        "added-file",
        "removed-file",
        "edit-outside-overlay",
        "edit-inside-overlay",
    ],
)
def test_drift_is_reported(tree: Path, break_it: Callable[[Path], None], expected: str) -> None:
    break_it(tree)
    problems = upstream_check.check()
    assert any(expected in p for p in problems), problems


def test_community_adapters_exclude_upstreams() -> None:
    names = upstream_check.community_adapters()
    assert "fin" in names
    assert not {"adk", "claude", "foundry", "langgraph", "openai"} & set(names)
