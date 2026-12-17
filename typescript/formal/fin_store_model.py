# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""Exhaustive model check of the Fin adapter's posting protocol.

FinAdapter.pushConversation (TS) and FinAdapter.push_conversation (Python) do:

    fresh = store.unsent(ids)      # R: read
    runtime.ingest(fresh)          # E: queue for posting (the POST runs in the background)
    store.add(fresh)               # A: mark saved; the webhook is then answered 200

This explores every interleaving of webhook workers, background POSTs and
process crashes (bounded), and checks two properties:

    NoDuplicate  no message is posted to the Context Service twice
    NoLoss       once nothing more can happen, every message was posted

The runtime dedupes within a process (a session's sent set), so two webhooks
in one process are safe; nothing dedupes across processes or restarts. A
crash loses the process's queue and sent set; if the webhook was not yet
answered, Intercom retries it in a fresh process.

The variant ``ack-then-add`` moves A after the POSTs succeed, to show the
trade-off: no loss, but a crash between POST and add posts twice.

Run: python typescript/formal/fin_store_model.py   (exits 1 if a result changes)
"""

from __future__ import annotations

import sys
from collections import deque
from collections.abc import Iterator
from dataclasses import dataclass, replace

MESSAGES = ("a", "b")


@dataclass(frozen=True)
class Worker:
    pc: str = "read"  # read -> enqueue -> [wait ->] add -> done
    fresh: frozenset[str] = frozenset()


@dataclass(frozen=True)
class Process:
    workers: tuple[Worker, ...]
    queue: frozenset[str] = frozenset()  # queued, not yet POSTed
    sent: frozenset[str] = frozenset()  # the runtime's per-session dedupe


@dataclass(frozen=True)
class State:
    store: frozenset[str]
    procs: tuple[Process, ...]
    posted: tuple[tuple[str, int], ...]  # message -> times POSTed
    crashes: int


def count(s: State, m: str) -> int:
    return dict(s.posted).get(m, 0)


def set_proc(s: State, i: int, p: Process) -> State:
    return replace(s, procs=(*s.procs[:i], p, *s.procs[i + 1 :]))


def set_worker(p: Process, j: int, w: Worker) -> Process:
    return replace(p, workers=(*p.workers[:j], w, *p.workers[j + 1 :]))


def steps(s: State, order: str) -> Iterator[tuple[str, State]]:
    for i, p in enumerate(s.procs):
        for j, w in enumerate(p.workers):
            name = f"p{i}.w{j}"
            if w.pc == "read":
                fresh = frozenset(MESSAGES) - s.store
                yield f"{name} unsent -> {sorted(fresh)}", set_proc(s, i, set_worker(p, j, Worker("enqueue" if fresh else "done", fresh)))
            elif w.pc == "enqueue":
                new = w.fresh - p.sent
                q = replace(set_worker(p, j, replace(w, pc="wait" if order == "ack-then-add" else "add")), queue=p.queue | new, sent=p.sent | new)
                yield f"{name} ingest {sorted(new)}", set_proc(s, i, q)
            elif w.pc == "wait" and not (w.fresh & p.queue):
                yield f"{name} POSTs acknowledged", set_proc(s, i, set_worker(p, j, replace(w, pc="add")))
            elif w.pc == "add":
                s2 = replace(s, store=s.store | w.fresh)
                yield f"{name} add {sorted(w.fresh)}; webhook answered", set_proc(s2, i, set_worker(p, j, replace(w, pc="done")))
        for m in sorted(p.queue):
            posted = tuple(sorted({**dict(s.posted), m: count(s, m) + 1}.items()))
            yield f"p{i} POST {m}", set_proc(replace(s, posted=posted), i, replace(p, queue=p.queue - {m}))
        busy = p.queue or any(w.pc != "done" for w in p.workers)
        if s.crashes and busy:
            # Unanswered webhooks are retried by Intercom in the restarted process.
            retried = tuple(Worker() if w.pc != "done" else w for w in p.workers)
            yield f"p{i} CRASH (queue {sorted(p.queue)} lost)", set_proc(replace(s, crashes=s.crashes - 1), i, Process(retried))


@dataclass(frozen=True)
class Config:
    name: str
    workers_per_process: tuple[int, ...]
    crashes: int
    order: str = "enqueue-then-add"


def check(cfg: Config) -> dict[str, list[str] | None]:
    init = State(frozenset(), tuple(Process(tuple(Worker() for _ in range(n))) for n in cfg.workers_per_process), (), cfg.crashes)
    parent: dict[State, tuple[State, str] | None] = {init: None}
    todo = deque([init])
    found: dict[str, list[str] | None] = {"NoDuplicate": None, "NoLoss": None}

    def trace(s: State) -> list[str]:
        out = []
        while parent[s] is not None:
            s, label = parent[s]  # type: ignore[misc]
            out.append(label)
        return out[::-1]

    while todo:
        s = todo.popleft()
        if found["NoDuplicate"] is None and any(n > 1 for _, n in s.posted):
            found["NoDuplicate"] = trace(s)
        nxt = list(steps(s, cfg.order))
        if not nxt and found["NoLoss"] is None and any(count(s, m) == 0 for m in MESSAGES):
            found["NoLoss"] = trace(s)
        for label, t in nxt:
            if t not in parent:
                parent[t] = (s, label)
                todo.append(t)
    print(f"{cfg.name}: {len(parent)} states")
    return found


# Expected result per configuration: True = the property holds in every reachable state.
#
# What it shows about the shipped order (enqueue-then-add):
# - one process is safe without crashes (the runtime's sent set dedupes);
# - workers sharing a store can post a message twice (no atomic claim);
# - one crash can both duplicate (POST done, add not) and lose (add done and
#   webhook answered, queue lost) a message. A POST that fails past its retry
#   budget is lost the same way. ack-then-add removes the loss and keeps the
#   duplicate, i.e. at-least-once.
EXPECTED = [
    (Config("one process, two concurrent webhooks", (2,), crashes=0), {"NoDuplicate": True, "NoLoss": True}),
    (Config("two processes sharing the store", (1, 1), crashes=0), {"NoDuplicate": False, "NoLoss": True}),
    (Config("one process, one crash", (1,), crashes=1), {"NoDuplicate": False, "NoLoss": False}),
    (Config("one process, one crash, ack-then-add", (1,), crashes=1, order="ack-then-add"), {"NoDuplicate": False, "NoLoss": True}),
    (Config("two processes, one crash, ack-then-add", (1, 1), crashes=1, order="ack-then-add"), {"NoDuplicate": False, "NoLoss": True}),
]


def main() -> int:
    changed = 0
    for cfg, want in EXPECTED:
        found = check(cfg)
        for prop, holds in want.items():
            got = found[prop] is None
            verdict = "holds" if got else "VIOLATED"
            mark = "" if got == holds else "   <-- changed: update EXPECTED or fix the code"
            changed += got != holds
            print(f"  {prop}: {verdict}{mark}")
            if found[prop]:
                for line in found[prop]:  # type: ignore[union-attr]
                    print(f"      {line}")
    return 1 if changed else 0


if __name__ == "__main__":
    sys.exit(main())
