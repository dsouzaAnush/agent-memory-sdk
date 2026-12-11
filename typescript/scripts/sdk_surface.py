# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file
"""Generate typescript/spec/sdk-surface.json: the SDK's public surface, language-neutral.

The Python package is the reference implementation. This script reads its
public names (``__all__`` of ``agentic_context`` and of every adapter package)
and each public class's methods, and writes them as JSON. Every other language
pins itself to that file with a parity map (``typescript/parity.json``)
and a test that fails when a name is neither ported nor marked not-applicable.

    uv run python typescript/scripts/sdk_surface.py           # rewrite typescript/spec/sdk-surface.json
    uv run python typescript/scripts/sdk_surface.py --check   # exit 1 if it is stale
    python typescript/scripts/sdk_surface.py --root ../other-checkout --out /tmp/surface.json
                                                   # any checkout, e.g. a released version

It parses source with ``ast`` (no imports, so no framework SDKs are needed) and
reads only git-tracked files, which is what CI sees.
"""

from __future__ import annotations

import argparse
import ast
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = Path(__file__).resolve().parents[1] / "spec" / "sdk-surface.json"
CORE = "agentic_context"


def tracked(pattern: str) -> list[Path]:
    out = subprocess.run(
        ["git", "ls-files", "--", pattern], cwd=ROOT, check=True, capture_output=True, text=True
    ).stdout
    return [ROOT / line for line in out.splitlines() if line]


def module_files() -> dict[str, Path]:
    """Dotted module name -> source file, for the core and every adapter package."""
    files: dict[str, Path] = {}
    for path in tracked("src/agentic_context/*.py"):
        files[module_name(path, ROOT / "src")] = path
    for path in tracked("adapters/*/src/agentic_context_*/*.py"):
        files[module_name(path, path.parents[1])] = path
    return files


def module_name(path: Path, src_root: Path) -> str:
    parts = list(path.relative_to(src_root).with_suffix("").parts)
    if parts[-1] == "__init__":
        parts.pop()
    return ".".join(parts)


def literal_all(tree: ast.Module) -> list[str]:
    for node in tree.body:
        targets = node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, ast.AnnAssign) else []
        if any(isinstance(t, ast.Name) and t.id == "__all__" for t in targets) and node.value is not None:
            return [str(v) for v in ast.literal_eval(node.value)]
    return []


def imports(tree: ast.Module, package: str) -> dict[str, tuple[str, str]]:
    """Local name -> (module, original name) for every ``from X import Y``, plus lazy maps."""
    found: dict[str, tuple[str, str]] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            base = node.module or ""
            if node.level:
                base = ".".join(package.split(".")[: len(package.split(".")) - node.level + 1] + ([base] if base else []))
            for alias in node.names:
                found.setdefault(alias.asname or alias.name, (base, alias.name))
        # _LAZY_ADAPTERS = {"Name": ("module", "attr"), ...}
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Dict):
            try:
                value = ast.literal_eval(node.value)
            except ValueError:
                continue
            for key, target in value.items():
                if isinstance(key, str) and isinstance(target, tuple) and len(target) == 2:
                    found[key] = (str(target[0]), str(target[1]))
    return found


def is_protocol(node: ast.ClassDef) -> bool:
    return any(
        (isinstance(b, ast.Name) and b.id == "Protocol") or (isinstance(b, ast.Attribute) and b.attr == "Protocol")
        for b in node.bases
    )


def describe(node: ast.AST) -> dict[str, object]:
    if isinstance(node, ast.ClassDef):
        kind = "protocol" if is_protocol(node) else "class"
        if any((isinstance(b, ast.Name) and b.id in {"Exception", "RuntimeError", "ValueError"}) or
               (isinstance(b, ast.Name) and b.id.endswith("Error")) for b in node.bases):
            kind = "error"
        methods = sorted(
            n.name
            for n in node.body
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and not n.name.startswith("_")
        )
        return {"kind": kind, "methods": collapse_async_twins(methods)}
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        return {"kind": "function"}
    return {"kind": "constant"}


def collapse_async_twins(methods: list[str]) -> list[str]:
    """``get_token`` + ``aget_token`` are one operation; other languages are async-only."""
    names = set(methods)
    return [m for m in methods if not (m.startswith("a") and m[1:] in names)]


class Resolver:
    def __init__(self) -> None:
        self.files = module_files()
        self.trees = {mod: ast.parse(path.read_text()) for mod, path in self.files.items()}

    def find(self, module: str, name: str, seen: frozenset[tuple[str, str]] = frozenset()) -> tuple[str, ast.AST] | None:
        if (module, name) in seen or module not in self.trees:
            return None
        seen = seen | {(module, name)}
        tree = self.trees[module]
        for node in tree.body:
            if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
                return module, node
            targets = node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, ast.AnnAssign) else []
            if any(isinstance(t, ast.Name) and t.id == name for t in targets):
                value = getattr(node, "value", None)
                if isinstance(value, ast.Name):  # alias: BeaconAuth = ContextAuth
                    return self.find(module, value.id, seen) or (module, node)
                return module, node
        package = module if self.files[module].name == "__init__.py" else module.rpartition(".")[0]
        source = imports(tree, package).get(name)
        if source:
            return self.find(source[0], source[1], seen)
        return None


def surface() -> dict[str, object]:
    resolver = Resolver()
    packages = sorted(m for m in resolver.trees if "." not in m and (m == CORE or m.startswith(CORE + "_")))
    out: dict[str, object] = {}
    for package in packages:
        symbols: dict[str, object] = {}
        for name in literal_all(resolver.trees[package]):
            found = resolver.find(package, name)
            if found is None:
                symbols[name] = {"kind": "unknown"}
                continue
            module, node = found
            entry = describe(node)
            if package != CORE and module.split(".")[0] != package:
                entry = {"kind": "reexport", "from": module.split(".")[0]}
            symbols[name] = entry
        out[package] = {"source": str(resolver.files[package].relative_to(ROOT)), "symbols": symbols}
    return {
        "$comment": "Generated by scripts/sdk_surface.py from the Python reference SDK. Do not edit.",
        "packages": out,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true", help="exit 1 if typescript/spec/sdk-surface.json is stale")
    parser.add_argument("--root", type=Path, help="read this git checkout instead of this repo (parsed, never imported)")
    parser.add_argument("--out", type=Path, help="write here instead of typescript/spec/sdk-surface.json")
    args = parser.parse_args()
    global ROOT, OUT
    if args.root:
        ROOT = args.root.resolve()
    if args.out:
        OUT = args.out.resolve()
    elif args.root:
        parser.error("--root needs --out, so the reference spec/sdk-surface.json is never overwritten")
    text = json.dumps(surface(), indent=2, sort_keys=True) + "\n"
    if args.check:
        if OUT.read_text() != text if OUT.exists() else True:
            print(f"{OUT} is stale; run: uv run python scripts/sdk_surface.py", file=sys.stderr)
            return 1
        print(f"{OUT.name} is current")
        return 0
    OUT.write_text(text)
    count = sum(len(p["symbols"]) for p in surface()["packages"].values())  # type: ignore[index]
    print(f"wrote {OUT} ({count} symbols)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
