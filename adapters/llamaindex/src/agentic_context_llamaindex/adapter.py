# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""LlamaIndex adapter for agent-context-sdk (``llama-index-core`` >= 0.14).

Give your agent the memory tools once, then run each turn through the
adapter::

    adapter = LlamaIndexAdapter(agent_id="support-bot")
    agent = FunctionAgent(llm=llm, system_prompt="You are a support agent.",
                          tools=[*my_tools, *adapter.default_tools(valid_pack_ids=["PlanRules"])])

    auth = ContextAuth(..., aid="support-bot", xid=end_user_id)
    output = await adapter.run(agent, "Where is my order?", session_id="conv-123",
                               auth=auth, memory=memory)
    ...
    await adapter.release(auth)   # when this user is done
    await adapter.close()         # at app shutdown

``run`` works for LlamaIndex's workflow agents (``FunctionAgent``,
``ReActAgent``) and for a multi-agent ``AgentWorkflow``.
For that run only it wraps the agent's memory, so every model call gets the
conversation's context and the context-pack catalog as a system message after
the memory's own; the memory tools read the conversation and end user from the
run's ``Context``, so one set of tools serves every user. When the run ends it
posts the turn (your message, each tool call and result, the final answer),
read from the ``AgentOutput`` LlamaIndex returns. Your memory keeps the chat
history exactly as it would without the adapter.

The adapter holds no credentials: every Beacon call takes the end user's
``auth=``, exactly as on ``OpenAIAdapter`` (which carries the Beacon side).
"""
from __future__ import annotations

import asyncio
import functools
import importlib
import importlib.util
import inspect
import json
import logging
import uuid
import warnings
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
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

_SDK_INSTALL_HINT = "pip install llama-index-core"


def _sdk(method: str, module: str) -> Any:
    try:
        return importlib.import_module(module)
    except ImportError as exc:
        raise ImportError(
            f"LlamaIndexAdapter.{method}() needs LlamaIndex:\n\n    {_SDK_INSTALL_HINT}\n"
        ) from exc


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


async def _empty() -> str:
    return ""


def _not_ready(message: str) -> str:
    return json.dumps({"status": "not_ready", "message": message}, indent=2)


@dataclass
class _Run:
    """One run's conversation and end user, as its tools see them."""

    session_id: str | None
    owner_id: str | None
    auth: PerCallAuth
    context: Any = None  # the system ChatMessage added to every model call


@functools.cache
def _arg_schemas() -> tuple[type, type]:
    """The memory tools' argument models (pydantic, as LlamaIndex expects)."""
    pydantic = importlib.import_module("pydantic")

    class RecallArgs(pydantic.BaseModel):  # type: ignore[misc,name-defined]
        topic: str = pydantic.Field("", description=RECALL_TOPIC_DESCRIPTION)

    class PackArgs(pydantic.BaseModel):  # type: ignore[misc,name-defined]
        context_pack_id: str = pydantic.Field(description=CONTEXT_PACK_ID_DESCRIPTION)
        params: str = pydantic.Field("", description=CONTEXT_PACK_PARAMS_DESCRIPTION)
        context_pack_version: int | None = pydantic.Field(None, description=CONTEXT_PACK_VERSION_DESCRIPTION)

    return RecallArgs, PackArgs


@functools.cache
def _run_memory_class() -> type:
    """``BaseMemory`` around the agent's own memory for one run (llama-index is
    optional and imported at call time, so the class is built on first use)."""
    memory_types = _sdk("run", "llama_index.core.memory")
    pydantic = importlib.import_module("pydantic")

    class RunMemory(memory_types.BaseMemory):  # type: ignore[misc,name-defined]
        """Reads and writes go to ``primary``; reads also get the run's context."""

        model_config = pydantic.ConfigDict(arbitrary_types_allowed=True)
        primary: Any
        run: Any

        @classmethod
        def class_name(cls) -> str:
            return "AgentMemoryRunMemory"

        @classmethod
        def from_defaults(cls, **kwargs: Any) -> Any:
            raise NotImplementedError("Built by LlamaIndexAdapter.run().")

        def _with_context(self, messages: list[Any]) -> list[Any]:
            if self.run.context is None:
                return messages
            index = 0
            while index < len(messages) and messages[index].role == "system":
                index += 1
            return [*messages[:index], self.run.context, *messages[index:]]

        def get(self, input: str | None = None, **kwargs: Any) -> list[Any]:
            return self._with_context(self.primary.get(input=input, **kwargs))

        async def aget(self, input: str | None = None, **kwargs: Any) -> list[Any]:
            return self._with_context(await self.primary.aget(input=input, **kwargs))

        def get_all(self) -> list[Any]:
            messages: list[Any] = self.primary.get_all()
            return messages

        async def aget_all(self) -> list[Any]:
            messages: list[Any] = await self.primary.aget_all()
            return messages

        def put(self, message: Any) -> None:
            self.primary.put(message)

        async def aput(self, message: Any) -> None:
            await self.primary.aput(message)

        def put_messages(self, messages: list[Any]) -> None:
            self.primary.put_messages(messages)

        async def aput_messages(self, messages: list[Any]) -> None:
            await self.primary.aput_messages(messages)

        def set(self, messages: list[Any]) -> None:
            self.primary.set(messages)

        async def aset(self, messages: list[Any]) -> None:
            await self.primary.aset(messages)

        def reset(self) -> None:
            self.primary.reset()

        async def areset(self) -> None:
            await self.primary.areset()

    return RunMemory


def _turn_items(turn: str, user_msg: Any, results: list[Any], output: Any) -> list[dict[str, Any]]:
    """Responses items for one run: the user's message, each tool call and
    result (the run's ``ToolCallResult`` events), and the final answer."""
    items: list[dict[str, Any]] = []
    text = user_msg if isinstance(user_msg, str) else getattr(user_msg, "content", None)
    if text:
        items.append({"type": "message", "role": "user", "content": text,
                      "id": f"{turn}-user", "timestamp": _now()})
    for call in results:
        tool_output = call.tool_output
        call_id = call.tool_id or f"call_{uuid.uuid4().hex[:24]}"
        when = _now()
        items.append({"type": "function_call", "call_id": call_id, "name": call.tool_name,
                      "arguments": json.dumps(call.tool_kwargs or {}, default=str, separators=(",", ":"),
                                              ensure_ascii=False),
                      "timestamp": when})
        items.append({"type": "function_call_output", "call_id": call_id,
                      "output": "" if tool_output.content is None else str(tool_output.content),
                      "timestamp": when})
    response = getattr(output, "response", None)
    answer = getattr(response, "content", None)
    if isinstance(answer, str) and answer:
        items.append({"type": "message", "role": "assistant", "content": answer,
                      "id": f"{turn}-answer", "timestamp": _now()})
    return items


class LlamaIndexAdapter(ItemsAdapterBase):
    """LlamaIndex adapter — one instance per process, serving N users and sessions.

    Holds no credentials: ``run``, ``push``, ``get_context``, ... take the end
    user's ``auth=`` (``ContextAuth`` / ``ApiKeyAuth`` with ``aid`` and
    ``xid``, or a signed-in ``UserContextAuth``). See
    :class:`ItemsAdapterBase` for the constructor options.
    """

    framework_name = "LlamaIndex"

    def __init__(self, agent_id: str, **kwargs: Any) -> None:
        if importlib.util.find_spec("llama_index") is None:
            warnings.warn(
                f"llama-index-core is not installed. LlamaIndexAdapter.run() / default_tools() "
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
        :meth:`run` binds, so one set serves every user: give them to your
        agent once, when you build it."""
        return [
            self.make_context_retrieval_tool(session_id, owner_id, auth=auth),
            self.make_get_context_pack_tool(list(valid_pack_ids or []), session_id, owner_id, auth=auth),
        ]

    def make_context_retrieval_tool(self, session_id: str | None = None, owner_id: str | None = None, *,
                                    auth: PerCallAuth | None = None) -> Any:
        """``recall_customer_context`` as a LlamaIndex ``FunctionTool``. Bound
        to one conversation and user when ``auth`` is given, else to each run's."""
        async def answer(run: _Run, topic: str = "") -> str:
            return await self.recall(run.session_id, run.owner_id, run.auth, topic or "")

        return self._tool(RECALL_TOOL_NAME, RECALL_TOOL_DESCRIPTION, _arg_schemas()[0], answer,
                          session_id, owner_id, auth)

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
        """``get_context_pack`` as a LlamaIndex ``FunctionTool`` (the official
        adapters' pack read). ``valid_pack_ids`` are the catalog until a
        server catalog loads; ``param_defaults`` are merged into every call's
        ``params``. Never raises (see :meth:`ItemsAdapterBase.answer_context_pack`)."""
        async def answer(run: _Run, context_pack_id: str = "", params: Any = "",
                         context_pack_version: int | None = None) -> str:
            return await self.answer_context_pack(
                run.session_id, run.owner_id, run.auth, context_pack_id or "", params,
                context_pack_version, param_defaults=param_defaults, timeout=timeout)

        tool = self._tool(GET_CONTEXT_PACK_TOOL_NAME, GET_CONTEXT_PACK_TOOL_DESCRIPTION, _arg_schemas()[1], answer,
                          session_id, owner_id, auth)
        self.pin_context_packs(valid_pack_ids)
        return tool

    def _tool(self, name: str, description: str, schema: type, answer: Callable[..., Awaitable[str]],
              session_id: str | None, owner_id: str | None, auth: PerCallAuth | None) -> Any:
        """A ``FunctionTool`` that runs ``answer`` for its bound conversation,
        or for the run's when it has no ``auth`` of its own."""
        tools = _sdk("default_tools", "llama_index.core.tools")
        if auth is not None:
            bound = _Run(session_id, owner_id, self.check_auth(auth))

            async def call_bound(**arguments: Any) -> str:
                return await answer(bound, **arguments)

            return tools.FunctionTool.from_defaults(async_fn=call_bound, name=name, description=description,
                                                    fn_schema=schema)

        workflow = _sdk("default_tools", "llama_index.core.workflow")

        async def call_in_run(ctx: Any, **arguments: Any) -> str:
            memory = await ctx.store.get("memory", default=None)
            run = getattr(memory, "run", None)
            if not isinstance(run, _Run):
                return _not_ready("No conversation is bound: run the agent with LlamaIndexAdapter.run().")
            return await answer(_Run(session_id or run.session_id, owner_id or run.owner_id, run.auth),
                                **arguments)

        # FunctionTool passes the run's Context to a parameter annotated with it.
        call_in_run.__annotations__["ctx"] = workflow.Context
        return tools.FunctionTool.from_defaults(async_fn=call_in_run, name=name, description=description,
                                                fn_schema=schema)

    # ─── One turn ─────────────────────────────────────────────────

    async def run(
        self,
        agent: Any,
        user_msg: Any = None,
        *,
        session_id: str,
        auth: PerCallAuth | None = None,
        owner_id: str | None = None,
        memory: Any = None,
        formatter: ContextFormatter | None = None,
        context_pack_catalog: bool = True,
        on_event: Callable[[Any], Any] | None = None,
        **run_kwargs: Any,
    ) -> Any:
        """Run one turn of a workflow agent or ``AgentWorkflow``
        (``agent.run(user_msg, memory=memory, **run_kwargs)``) for one
        conversation and user, and post it. Returns LlamaIndex's
        ``AgentOutput``.

        ``memory`` is the conversation's LlamaIndex memory (a ``Memory`` or
        ``ChatMemoryBuffer``; when omitted, the ``ChatMemoryBuffer`` LlamaIndex
        itself would build). ``on_event`` is called (or awaited) with each
        streamed workflow event, for token streaming.
        ``context_pack_catalog=False`` leaves the context-pack instruction and
        catalog out of the prompt. Agent Memory failures are logged and never
        fail the run.
        """
        user = self.check_auth(auth)
        llms = _sdk("run", "llama_index.core.llms")
        memory_module = _sdk("run", "llama_index.core.memory")
        events = _sdk("run", "llama_index.core.agent.workflow")

        block = ""
        try:
            seeded, packs = await asyncio.gather(
                self.seeded_context(session_id, owner_id, user, formatter),
                self.context_pack_block(session_id, owner_id, user) if context_pack_catalog else _empty())
            block = "\n\n".join(part for part in (seeded, packs) if part)
        except Exception:  # Agent Memory must never fail the run
            logger.warning("[LlamaIndex] context seeding failed [session=%s]; continuing without it",
                           session_id[:8], exc_info=True)

        run = _Run(session_id, owner_id, user,
                   llms.ChatMessage(role="system", content=block) if block else None)
        ctx = run_kwargs.get("ctx")
        if memory is None and ctx is not None:
            memory = await ctx.store.get("memory", default=None)  # a resumed run keeps its memory
        if memory is None:  # what LlamaIndex builds: a buffer sized to the (root) agent's model
            root = agent.agents[agent.root_agent] if hasattr(agent, "root_agent") else agent
            memory = memory_module.ChatMemoryBuffer.from_defaults(llm=getattr(root, "llm", None))
        wrapped = _run_memory_class()(primary=memory, run=run)

        results: list[Any] = []  # ToolCallResult events: AgentOutput.tool_calls misses return_direct ones
        handler = None
        try:
            if ctx is not None:
                await ctx.store.set("memory", wrapped)
            handler = agent.run(user_msg, memory=wrapped, **run_kwargs)
            async for event in handler.stream_events():
                if isinstance(event, events.ToolCallResult):
                    results.append(event)
                if on_event is not None:
                    result = on_event(event)
                    if inspect.isawaitable(result):
                        await result
            output = await handler
        except BaseException:
            if handler is not None and not handler.done():
                await handler.cancel_run()  # never leave the agent running unseen
            raise
        finally:
            # The run's Context outlives it (resume, serialize): hand back the plain memory.
            run_ctx = ctx if ctx is not None else getattr(handler, "ctx", None)
            if run_ctx is not None:
                await run_ctx.store.set("memory", memory)

        turn = uuid.uuid4().hex
        try:
            await self.push_items(session_id, _turn_items(turn, user_msg, results, output), owner_id=owner_id,
                                  interaction_id=turn, auth=user)
        except Exception:  # ingestion is best-effort: never fail the run
            logger.warning("[LlamaIndex] ingest failed [session=%s]", session_id[:8], exc_info=True)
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
        """Records for Responses items (as ``run`` collects them). Pure."""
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
        """Post one exchange you ran yourself (a LlamaIndex run outside
        :meth:`run`, or a stored history): the customer's message and the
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


__all__ = ["LlamaIndexAdapter"]
