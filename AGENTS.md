# Working in this repo

The community edition of the Agent Context SDK: the upstream Python SDK, community Python adapters, a TypeScript port in `typescript/` and a Java port in `java/`.

## Check before you say done

```bash
cd typescript && npm run check
```

This runs the formatter check, typecheck, lint, import boundaries, dead code, Python parity, codegen drift and tests. For Java changes, or changes to `typescript/spec/` or `typescript/test/fixtures/` (the Java tests read them):

```bash
cd java && mvn verify
```

For Python changes, also run:

```bash
uv run python typescript/scripts/build_fixtures.py --check
```

```bash
uv run python typescript/formal/fin_store_model.py
```

```bash
python3 community/upstream_check.py
uv run mypy --config-file community/mypy.ini $(python3 community/upstream_check.py adapters | sed 's|[^ ]*|adapters/&/src|g')
```

The first checks that `src/agentic_context/` is the upstream release in `community/upstream.json` plus `community/upstream-overlay.patch` (the façade's community adapter listings) and nothing else. After an upstream sync, record the new release with `python3 community/upstream_check.py update vX.Y.Z` and review the overlay diff.

CI runs all of these. The tools enforce the rest; the rules below are the ones they can't.

## Rules

- **Python is the reference.** When the TypeScript or Java port and Python disagree, change the port unless the Python behavior is a bug that upstream has also fixed. Never edit a fixture by hand: change `typescript/scripts/build_fixtures.py` and regenerate with `uv run python typescript/scripts/build_fixtures.py`.
- **`src/agentic_context/` stays upstream's** (salesforce-misc/agent-context-sdk), apart from the recorded overlay; `community/upstream_check.py` enforces it. Community code goes in `adapters/<name>/`, `typescript/` or `java/`. Don't grow the overlay to get around the check: a change upstream needs belongs upstream.
- **A new Python public name needs a parity entry.** Port it, or mark it `na` or `pending` in `typescript/parity.json` and `java/parity.json` with a reason a reader can check.
- **Never weaken a check to make it pass.** That includes an `eslint-disable` without a reason, a looser type, a skipped test, or a changed expected result in `typescript/formal/fin_store_model.py`. If a check is wrong, fix the check and explain why in the commit.
- **Delivery semantics are documented, not assumed.** The Fin store protocol is neither exactly-once nor at-least-once (see the model). Don't describe it otherwise in docs or comments.
- **Secrets stay out of logs and the repo.** Log a token or key only through `keyHint` (`typescript/src/auth.ts`) (the `no-secret-in-log` rule catches the obvious cases). `examples/*.env` is gitignored.
- **No outbound actions from tests or scripts.** Live tests (`*.live.test.ts`) run only with `SMOKE_LIVE=1` and credentials, never in default CI.
