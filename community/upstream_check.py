# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""Check that the core SDK is still upstream's, plus only the recorded overlay.

The community edition keeps ``src/agentic_context/`` identical to an upstream
release (salesforce-misc/agent-context-sdk) so that syncing stays a fast
forward. The one exception is the overlay in ``upstream-overlay.patch``: the
façade in ``__init__.py`` also lists the community adapters.

``upstream.json`` records, for the upstream release this fork tracks, the git
blob hash of every file in ``src/agentic_context/`` and the names of upstream's
own adapters. The check needs no network:

* the files under ``src/agentic_context/`` are exactly upstream's files;
* every file the overlay doesn't touch hashes to upstream's blob;
* every file the overlay touches hashes to upstream's blob once the overlay
  is reversed, so the overlay is the only change.

    python3 community/upstream_check.py              # check (CI runs this)
    python3 community/upstream_check.py adapters     # community adapter names
    python3 community/upstream_check.py update v0.12.0

``update REF`` is for an upstream sync: fetch upstream's tag first
(``git fetch https://github.com/salesforce-misc/agent-context-sdk tag v0.12.0``),
merge, then run it to record that release and the overlay as it now stands.
Review the new overlay patch in the diff: it must still be adapter listings only.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CORE = "src/agentic_context"
MANIFEST = ROOT / "community" / "upstream.json"
OVERLAY = ROOT / "community" / "upstream-overlay.patch"


def _git(*args: str, cwd: Path = ROOT, stdin: bytes | None = None) -> str:
    return subprocess.run(
        ["git", *args], cwd=cwd, input=stdin, capture_output=True, check=True
    ).stdout.decode()


def _blob_hash(path: Path) -> str:
    # --no-filters: hash the bytes on disk, the same as git stores them here.
    return _git("hash-object", "--no-filters", str(path)).strip()


def _core_files() -> list[str]:
    core = ROOT / CORE
    return sorted(
        p.relative_to(ROOT).as_posix()
        for p in core.rglob("*")
        if p.is_file() and "__pycache__" not in p.parts and p.suffix != ".pyc"
    )


def _overlay_files(patch: str) -> list[str]:
    return sorted(
        line.removeprefix("+++ b/") for line in patch.splitlines() if line.startswith("+++ b/")
    )


def community_adapters() -> list[str]:
    upstream = set(json.loads(MANIFEST.read_text())["adapters"])
    return sorted(
        p.name
        for p in (ROOT / "adapters").iterdir()
        if p.is_dir() and (p / "pyproject.toml").exists() and p.name not in upstream
    )


def check() -> list[str]:
    manifest = json.loads(MANIFEST.read_text())
    expected: dict[str, str] = manifest["files"]
    patch = OVERLAY.read_text()
    patched = _overlay_files(patch)
    problems: list[str] = []

    local = _core_files()
    for path in sorted(set(local) - set(expected)):
        problems.append(f"{path}: not in upstream {manifest['tag']}")
    for path in sorted(set(expected) - set(local)):
        problems.append(f"{path}: upstream {manifest['tag']} has it, this tree doesn't")
    for path in patched:
        if path not in expected:
            problems.append(f"{path}: the overlay patches a file upstream doesn't have")

    for path in sorted(set(local) & set(expected) - set(patched)):
        if _blob_hash(ROOT / path) != expected[path]:
            problems.append(
                f"{path}: differs from upstream {manifest['tag']} "
                "(community code goes in adapters/ or typescript/)"
            )

    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        for path in patched:
            if path in local:
                (work / path).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / path, work / path)
        try:
            _git("apply", "-R", "-", cwd=work, stdin=patch.encode())
        except subprocess.CalledProcessError as err:
            problems.append(
                "upstream-overlay.patch no longer matches the files it patches: "
                + err.stderr.decode().strip()
            )
            return problems
        for path in patched:
            if path in expected and _blob_hash(work / path) != expected[path]:
                problems.append(
                    f"{path}: changed beyond the recorded overlay "
                    "(only the community adapter listings may differ from upstream)"
                )
    return problems


def update(ref: str) -> None:
    files = {}
    for line in _git("ls-tree", "-r", ref, "--", CORE).splitlines():
        meta, path = line.split("\t", 1)
        files[path] = meta.split()[2]
    adapters = sorted(
        Path(line).name
        for line in _git("ls-tree", "-d", "--name-only", ref, "adapters/").splitlines()
    )
    commit = _git("rev-parse", f"{ref}^{{commit}}").strip()
    MANIFEST.write_text(
        json.dumps(
            {
                "upstream": "https://github.com/salesforce-misc/agent-context-sdk",
                "tag": ref,
                "commit": commit,
                "adapters": adapters,
                "files": files,
            },
            indent=2,
        )
        + "\n"
    )
    OVERLAY.write_text(_git("diff", "--no-color", "--no-ext-diff", ref, "--", CORE))
    print(f"recorded {ref} ({commit[:7]}): {len(files)} files, {len(adapters)} adapters")


def main(argv: list[str]) -> int:
    if argv[:1] == ["update"] and len(argv) == 2:
        update(argv[1])
        return 0
    if argv == ["adapters"]:
        print(" ".join(community_adapters()))
        return 0
    if argv:
        print(__doc__, file=sys.stderr)
        return 2
    problems = check()
    tag = json.loads(MANIFEST.read_text())["tag"]
    if problems:
        print(f"src/agentic_context is not upstream {tag} plus the overlay:")
        for problem in problems:
            print(f"  {problem}")
        return 1
    print(f"src/agentic_context is upstream {tag} plus the recorded overlay")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
