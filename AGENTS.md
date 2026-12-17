# Working in this repo

The community edition of the Agent Context SDK: the upstream Python SDK, community Python adapters, and a TypeScript port in `typescript/`.

## Check before you say done

```bash
cd typescript && npm run check
```

This runs the formatter check, typecheck, lint, import boundaries, dead code, Python parity, codegen drift and tests. For Python changes, also run:

```bash
uv run python typescript/scripts/build_fixtures.py --check
```

```bash
uv run python typescript/formal/fin_store_model.py
```

CI runs all of these. The tools enforce the rest; the rules below are the ones they can't.

## Rules

- **Python is the reference.** When the TypeScript port and Python disagree, change TypeScript unless the Python behavior is a bug that upstream has also fixed. Never edit a fixture by hand: change `typescript/scripts/build_fixtures.py` and regenerate with `uv run python typescript/scripts/build_fixtures.py`.
- **`src/agentic_context/` stays identical to upstream** (salesforce-misc/agent-context-sdk). Community code goes in `adapters/<name>/` or `typescript/`.
- **A new Python public name needs a parity entry.** Port it, or mark it `na` or `pending` in `typescript/parity.json` with a reason a reader can check.
- **Never weaken a check to make it pass.** That includes an `eslint-disable` without a reason, a looser type, a skipped test, or a changed expected result in `typescript/formal/fin_store_model.py`. If a check is wrong, fix the check and explain why in the commit.
- **Delivery semantics are documented, not assumed.** The Fin store protocol is neither exactly-once nor at-least-once (see the model). Don't describe it otherwise in docs or comments.
- **Secrets stay out of logs and the repo.** Log a token or key only through `keyHint` (`typescript/src/auth.ts`) (the `no-secret-in-log` rule catches the obvious cases). `examples/*.env` is gitignored.
- **No outbound actions from tests or scripts.** Live tests (`*.live.test.ts`) run only with `SMOKE_LIVE=1` and credentials, never in default CI.
