# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""CrewAI adapter for agent-context-sdk (``crewai`` >= 1.15.25).

Give your agents the memory tools once, then run each turn through the
adapter::

    adapter = CrewAIAdapter(agent_id="support-bot")
    support = Agent(role="Support", goal="...", backstory="...",
                    tools=[*my_tools, *adapter.default_tools(valid_pack_ids=["PlanRules"])])

    auth = ContextAuth(..., aid="support-bot", xid=end_user_id)
    output = await adapter.kickoff(support, "Where is my order?",
                                   session_id="conv-123", auth=auth)
    # A crew: inputs interpolate into its tasks; user_message is what the
    # customer said, the text that is ingested as their message.
    output = await adapter.kickoff(crew, inputs={"question": text}, user_message=text,
                                   session_id="conv-123", auth=auth)
    ...
    await adapter.release(auth)   # when this user is done
    await adapter.close()         # at app shutdown

``kickoff`` binds the conversation and its end user for that run only (a
context variable, so concurrent kickoffs never mix): the memory tools answer
for them, every agent's model calls get the conversation's context and the
context-pack catalog as a system message, and the turn is posted when the run
ends (your message, each tool call and result, the final answer). It runs the
agent's ``kickoff_async`` or the crew's native ``akickoff``, through
execution-scoped CrewAI hooks, so nothing is registered globally.

The adapter holds no credentials: every Beacon call takes the end user's
``auth=``, exactly as on ``OpenAIAdapter`` (which carries the Beacon side).
CrewAI runs tools in worker threads; the tools hand each Beacon call back to
the event loop ``kickoff`` was awaited on.
"""
from __future__ import annotations

import asyncio
import contextvars
import functools
import importlib
import importlib.util
import json
import logging
import threading
import uuid
import warnings
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from agentic_context_openai.items_adapter import (
    CONTEXT_PACK_ID_DESCRIPTION,
    CONTEXT_PACK_PARAMS_DESCRIPTION,
    CONTEXT_PACK_VERSION_DESCRIPTION,
    GET_CONTEXT_PACK_TOOL_DESCRIPTION,
    GET_CONTEXT_PACK_TOOL_NAME,
    RECALL_TOOL_DESCRIPTION,
    RECALL_TOOL_NAME,
    RECALL_TOPIC_DESCRIPTION,
    ContextFormatter,
    ItemsAdapterBase,
)

from agentic_context import CONTEXT_PACK_TIMEOUT_S, Record
from agentic_context._connections import PerCallAuth

logger = logging.getLogger(__name__)

_SDK_MODULE = "crewai"
_SDK_INSTALL_HINT = "pip install crewai"


def _sdk(method: str, module: str = _SDK_MODULE) -> Any:
    try:
        return importlib.import_module(module)
    except ImportError as exc:
        raise ImportError(
            f"CrewAIAdapter.{method}() needs CrewAI:\n\n    {_SDK_INSTALL_HINT}\n"
        ) from exc


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _not_ready(message: str) -> str:
    return json.dumps({"status": "not_ready", "message": message}, indent=2)


@dataclass
class _Run:
    """One kickoff: its conversation, end user, event loop and collected turn."""

    session_id: str
    owner_id: str | None
    auth: PerCallAuth
    loop: asyncio.AbstractEventLoop
    context: dict[str, str] | None
    items: list[dict[str, Any]] = field(default_factory=list)
    lock: threading.Lock = field(default_factory=threading.Lock)


_current: contextvars.ContextVar[_Run | None] = contextvars.ContextVar("agent_memory_crewai_run", default=None)


@functools.cache
def _tool_classes() -> tuple[type, type]:
    tools = _sdk("default_tools", "crewai.tools")
    pydantic = importlib.import_module("pydantic")

    class RecallArgs(pydantic.BaseModel):  # type: ignore[misc,name-defined]
        topic: str = pydantic.Field("", description=RECALL_TOPIC_DESCRIPTION)

    class PackArgs(pydantic.BaseModel):  # type: ignore[misc,name-defined]
        context_pack_id: str = pydantic.Field(description=CONTEXT_PACK_ID_DESCRIPTION)
        params: str = pydantic.Field("", description=CONTEXT_PACK_PARAMS_DESCRIPTION)
        context_pack_version: int | None = pydantic.Field(None, description=CONTEXT_PACK_VERSION_DESCRIPTION)

    # crewai is optional and imported at call time, so its base class is Any here.
    class MemoryTool(tools.BaseTool):  # type: ignore[misc,name-defined]
        """A memory tool: bound to one conversation and user, or to each kickoff's."""

        adapter: Any = None
        session_id: str | None = None
        owner_id: str | None = None
        auth: Any = None

        def _target(self) -> tuple[str | None, str | None, Any]:
            run = _current.get()
            if self.auth is not None:
                return self.session_id, self.owner_id, self.auth
            if run is None:
                return None, None, None
            return self.session_id or run.session_id, self.owner_id or run.owner_id, run.auth

        async def answer(self, **arguments: Any) -> str:
            """The tool's answer, awaited on the adapter's event loop."""
            session_id, owner_id, auth = self._target()
            if auth is None:
                return _not_ready("No conversation is bound: run the agent with CrewAIAdapter.kickoff().")
            result: str = await self._ask(session_id, owner_id, auth, **arguments)
            return result

        async def _ask(self, session_id: str | None, owner_id: str | None, auth: Any,
                       **arguments: Any) -> str:
            raise NotImplementedError

        def _run(self, **arguments: Any) -> str:
            # CrewAI runs tools in worker threads; the Beacon connections live
            # on the loop kickoff() was awaited on.
            run = _current.get()
            if run is None:
                return _not_ready("No conversation is bound: run the agent with CrewAIAdapter.kickoff().")
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                return asyncio.run_coroutine_threadsafe(self.answer(**arguments), run.loop).result()
            # Blocking on the loop thread would deadlock the loop the answer needs.
            logger.warning("[CrewAI] %s called on an event loop thread; returning not_ready", self.name)
            return _not_ready("The memory tool was called on an event loop thread.")

        async def _arun(self, **arguments: Any) -> str:
            run = _current.get()
            if run is None or asyncio.get_running_loop() is run.loop:
                return await self.answer(**arguments)
            return await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(self.answer(**arguments), run.loop))

    class RecallTool(MemoryTool):
        name: str = RECALL_TOOL_NAME
        description: str = RECALL_TOOL_DESCRIPTION
        args_schema: type = RecallArgs

        async def _ask(self, session_id: str | None, owner_id: str | None, auth: Any,
                       **arguments: Any) -> str:
            result: str = await self.adapter.recall(session_id, owner_id, auth, arguments.get("topic") or "")
            return result

    class PackTool(MemoryTool):
        name: str = GET_CONTEXT_PACK_TOOL_NAME
        description: str = GET_CONTEXT_PACK_TOOL_DESCRIPTION
        args_schema: type = PackArgs
        param_defaults: Any = None
        pack_timeout: float | None = CONTEXT_PACK_TIMEOUT_S

        async def _ask(self, session_id: str | None, owner_id: str | None, auth: Any,
                       **arguments: Any) -> str:
            result: str = await self.adapter.answer_context_pack(
                session_id, owner_id, auth, arguments.get("context_pack_id") or "",
                arguments.get("params", ""), arguments.get("context_pack_version"),
                param_defaults=self.param_defaults, timeout=self.pack_timeout)
            return result

    return RecallTool, PackTool


class CrewAIAdapter(ItemsAdapterBase):
    """CrewAI adapter — one instance per process, serving N users and sessions.

    Holds no credentials: ``kickoff``, ``push``, ``get_context``, ... take the
    end user's ``auth=`` (``ContextAuth`` / ``ApiKeyAuth`` with ``aid`` and
    ``xid``, or a signed-in ``UserContextAuth``). See
    :class:`ItemsAdapterBase` for the constructor options.
    """

    framework_name = "CrewAI"

    def __init__(self, agent_id: str, **kwargs: Any) -> None:
        if importlib.util.find_spec(_SDK_MODULE) is None:
            warnings.warn(
                f"crewai is not installed. CrewAIAdapter.kickoff() / default_tools() "
                f"will fail until you install it:\n\n    {_SDK_INSTALL_HINT}\n",
                stacklevel=2,
            )
        super().__init__(agent_id, **kwargs)

    # ─── Tools ────────────────────────────────────────────────────

    def default_tools(
        self,
        session_id: str | None = None,
        owner_id: str | None = None,
        *,
        valid_pack_ids: list[str] | None = None,
        auth: PerCallAuth | None = None,
    ) -> list[Any]:
        """Both memory tools, as on every official adapter:
        ``recall_customer_context`` and ``get_context_pack``.

        Without ``auth`` they answer for whichever conversation the current
        :meth:`kickoff` binds, so one set serves every user: give them to
        your agents once, when you build them."""
        return [
            self.make_context_retrieval_tool(session_id, owner_id, auth=auth),
            self.make_get_context_pack_tool(list(valid_pack_ids or []), session_id, owner_id, auth=auth),
        ]

    def make_context_retrieval_tool(self, session_id: str | None = None, owner_id: str | None = None, *,
                                    auth: PerCallAuth | None = None) -> Any:
        """``recall_customer_context`` as a CrewAI ``BaseTool``. Bound to one
        conversation and user when ``auth`` is given, else to each kickoff's."""
        user = self.check_auth(auth) if auth is not None else None
        recall, _ = _tool_classes()
        return recall(adapter=self, session_id=session_id, owner_id=owner_id, auth=user)

    def make_get_context_pack_tool(
        self,
        valid_pack_ids: list[str],
        session_id: str | None = None,
        owner_id: str | None = None,
        *,
        auth: PerCallAuth | None = None,
        param_defaults: dict[str, Any] | None = None,
        timeout: float | None = CONTEXT_PACK_TIMEOUT_S,
    ) -> Any:
        """``get_context_pack`` as a CrewAI ``BaseTool`` (the official
        adapters' pack read). ``valid_pack_ids`` are the catalog until a
        server catalog loads; ``param_defaults`` are merged into every call's
        ``params``. Never raises (see :meth:`ItemsAdapterBase.answer_context_pack`)."""
        user = self.check_auth(auth) if auth is not None else None
        self.pin_context_packs(valid_pack_ids)
        _, pack = _tool_classes()
        return pack(adapter=self, session_id=session_id, owner_id=owner_id, auth=user,
                    param_defaults=param_defaults, pack_timeout=timeout)

    # ─── One turn ─────────────────────────────────────────────────

    async def kickoff(
        self,
        target: Any,
        message: Any = None,
        *,
        session_id: str,
        auth: PerCallAuth | None = None,
        owner_id: str | None = None,
        inputs: dict[str, Any] | None = None,
        user_message: str | None = None,
        formatter: ContextFormatter | None = None,
        context_pack_catalog: bool = True,
        **kickoff_kwargs: Any,
    ) -> Any:
        """Run one turn of an ``Agent`` (``kickoff_async(message)``) or a
        ``Crew`` (``akickoff(inputs=inputs)``) for one conversation and user,
        and post it. Returns CrewAI's output.

        ``user_message`` is the customer's text to ingest; for an agent it
        defaults to ``message`` when that is a string. ``context_pack_catalog=False``
        leaves the context-pack instruction and catalog out of the prompt.
        Agent Memory failures are logged and never fail the run.
        """
        user = self.check_auth(auth)
        hooks = _sdk("kickoff", "crewai.hooks.dispatch")
        is_crew = hasattr(target, "akickoff") and hasattr(target, "tasks")
        if user_message is None and not is_crew and isinstance(message, str):
            user_message = message

        block = ""
        try:
            seeded = await self.seeded_context(session_id, owner_id, user, formatter)
            packs = (await self.context_pack_block(session_id, owner_id, user)
                     if context_pack_catalog else "")
            block = "\n\n".join(part for part in (seeded, packs) if part)
        except Exception:  # Agent Memory must never fail the run
            logger.warning("[CrewAI] context seeding failed [session=%s]; continuing without it",
                           session_id[:8], exc_info=True)

        run = _Run(session_id, owner_id, user, asyncio.get_running_loop(),
                   {"role": "system", "content": block} if block else None)
        if user_message:
            run.items.append({"type": "message", "role": "user", "content": user_message,
                              "id": f"{uuid.uuid4().hex}-user", "timestamp": _now()})

        def add_context(context: Any) -> None:
            if run.context is None or context.agent is None:
                return  # direct LLM calls (planning, memory analysis) get none
            messages = context.messages
            if any(m is run.context for m in messages):
                return
            index = 0
            while index < len(messages) and messages[index].get("role") == "system":
                index += 1
            messages.insert(index, run.context)  # in place, as CrewAI requires

        def record_tool(context: Any) -> None:
            call_id = f"call_{uuid.uuid4().hex[:24]}"
            arguments = json.dumps(context.tool_input or {}, default=str, separators=(",", ":"),
                                   ensure_ascii=False)
            when = _now()
            with run.lock:  # tools of one crew can run in parallel threads
                run.items.append({"type": "function_call", "call_id": call_id, "name": context.tool_name,
                                  "arguments": arguments, "timestamp": when})
                run.items.append({"type": "function_call_output", "call_id": call_id,
                                  "output": "" if context.tool_result is None else str(context.tool_result),
                                  "timestamp": when})

        token = _current.set(run)
        try:
            with hooks.scoped_hooks():
                hooks.register_scoped(hooks.InterceptionPoint.PRE_MODEL_CALL, add_context)
                hooks.register_scoped(hooks.InterceptionPoint.POST_TOOL_CALL, record_tool)
                if is_crew:
                    output = await target.akickoff(inputs=inputs, **kickoff_kwargs)
                else:
                    output = await target.kickoff_async(message, **kickoff_kwargs)
        finally:
            _current.reset(token)

        answer = getattr(output, "raw", None)
        if isinstance(answer, str) and answer:
            run.items.append({"type": "message", "role": "assistant", "content": answer,
                              "id": f"{uuid.uuid4().hex}-answer", "timestamp": _now()})
        try:
            await self.push_items(session_id, run.items, owner_id=owner_id,
                                  interaction_id=uuid.uuid4().hex, auth=user)
        except Exception:  # ingestion is best-effort: never fail the run
            logger.warning("[CrewAI] ingest failed [session=%s]", session_id[:8], exc_info=True)
        return output

    # ─── Ingestion ────────────────────────────────────────────────

    def snapshot(
        self,
        session_id: str,
        items: Any = None,
        *,
        owner_id: str | None = None,
        interaction_id: str | None = None,
    ) -> list[Record]:
        """Records for Responses items (as ``kickoff`` collects them). Pure."""
        return self.snapshot_items(session_id, list(items or []), owner_id=owner_id,
                                   interaction_id=interaction_id)

    async def push(
        self,
        session_id: str,
        user_message: str,
        answer: str,
        *,
        owner_id: str | None = None,
        interaction_id: str | None = None,
        auth: PerCallAuth | None = None,
    ) -> None:
        """Post one exchange you ran yourself (a CrewAI run outside
        :meth:`kickoff`, or a stored history): the customer's message and the
        answer. A re-push writes again: nothing is deduped."""
        turn = interaction_id or uuid.uuid4().hex
        items = [
            {"type": "message", "role": "user", "content": user_message, "id": f"{turn}-user",
             "timestamp": _now()},
            {"type": "message", "role": "assistant", "content": answer, "id": f"{turn}-answer",
             "timestamp": _now()},
        ]
        await self.push_items(session_id, [i for i in items if i["content"]], owner_id=owner_id,
                              interaction_id=turn, auth=auth)


__all__ = ["CrewAIAdapter"]
