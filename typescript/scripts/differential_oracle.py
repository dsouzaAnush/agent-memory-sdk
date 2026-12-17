# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""Python side of test/differential.test.ts: read generated cases as JSON on
stdin, answer with what the Python SDK makes of each. The TypeScript test
runs the same cases through the port and compares.

    {"json": [<JSON text>...], "plain": [<html>...], "conversations": [<conversation>...],
     "agent_id": "...", "owner_id": "..."}
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from agentic_context_fin import FinAdapter, items_from_conversation, plain_text
from build_fixtures import _record_json


def main() -> None:
    cases = json.load(sys.stdin)
    adapter = FinAdapter(cases["agent_id"])
    out = {
        "json": [json.dumps(json.loads(text)) for text in cases["json"]],
        "plain": [plain_text(body) for body in cases["plain"]],
        "items": [items_from_conversation(c) for c in cases["conversations"]],
        "records": [
            [_record_json(r) for r in adapter.snapshot(c, owner_id=cases["owner_id"])] for c in cases["conversations"]
        ],
    }
    if "charref_max" in cases:
        # Every decimal numeric reference, as one string: exhaustive, not sampled.
        out["charrefs"] = "\x00".join(plain_text(f"x&#{n};x")[1:-1] for n in range(cases["charref_max"] + 1))
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
