# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""AWS Strands Agents adapter for agent-context-sdk (``strands-agents`` >= 1.60).

One Strands plugin per conversation adds the memory tools every adapter
offers (``recall_customer_context`` and ``get_context_pack``), adds the
conversation's context and the context-pack catalog to the system prompt,
and ingests every invocation::

    adapter = StrandsAdapter(agent_id="support-bot")
    auth = ContextAuth(..., aid="support-bot", xid=end_user_id)

    agent = Agent(model=model, system_prompt="You are a support agent.", tools=my_tools,
                  plugins=[adapter.plugin("conv-123", auth=auth)])
    result = await agent.invoke_async("Where is my order?")
    ...
    await adapter.release(auth)   # when this user is done
    await adapter.close()         # at app shutdown

A Strands ``Agent`` holds one conversation, so give each conversation its
own agent and plugin. The turn is read from the ``MessageAddedEvent``s
between ``BeforeInvocationEvent`` and ``AfterInvocationEvent`` (your prompt,
each assistant message and tool result), so earlier history is never re-sent:
one POST per invocation. The context is added for the invocation only; the
agent's own system prompt is put back afterwards.

Or ingest messages yourself: ``await adapter.push("conv-123", agent.messages,
auth=auth)`` (a re-push writes again: nothing is deduped).

The adapter holds no credentials: every Beacon call takes the end user's
``auth=``, exactly as on ``OpenAIAdapter`` (which carries the Beacon side).
Use the async entry points (``invoke_async``, ``stream_async``) from one
event loop: the sync ``agent(...)`` call runs each invocation on a new loop,
and the adapter's connections belong to the loop that opened them.

The TypeScript port is ``StrandsAdapter`` in ``@anushdsouza/agent-memory-sdk/strands``.
"""
from __future__ import annotations

import asyncio
import functools
import importlib
import importlib.util
import json
import logging
import uuid
import warnings
from collections.abc import Sequence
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

PLUGIN_NAME = "agentic-context"

_SDK_MODULE = "strands"
_SDK_INSTALL_HINT = "pip install strands-agents"


def _sdk(method: str, module: str = _SDK_MODULE) -> Any:
    try:
        return importlib.import_module(module)
    except ImportError as exc:
        raise ImportError(
            f"StrandsAdapter.{method}() needs Strands Agents:\n\n    {_SDK_INSTALL_HINT}\n"
        ) from exc


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _json(value: Any) -> str:
    return json.dumps(value, default=str, separators=(",", ":"), ensure_ascii=False)


def _result_text(content: Sequence[Any]) -> str:
    """A tool result's content as text: text verbatim, JSON compact, media by kind."""
    parts = []
    for block in content or []:
        if "text" in block:
            parts.append(str(block["text"]))
        elif "json" in block:
            parts.append(_json(block["json"]))
        else:
            parts.append(f"[{next(iter(block), 'content')}]")
    return "\n".join(parts)


def items_from_messages(
    messages: Sequence[Any], timestamps: Sequence[str | None] | None = None,
) -> list[dict[str, Any]]:
    """Strands ``Message`` dicts → Responses items, one per content block.

    Ids come from each message's ``tracking_id``: the id itself for a
    single-block message, else ``{tracking_id}-{block index}`` (messages
    without one use their position). Tool uses take their ``toolUseId``, so
    calls and results pair up. ``timestamps`` gives each message's time
    (Strands messages carry none); missing ones are now.
    """
    items: list[dict[str, Any]] = []
    for index, message in enumerate(messages):
        when = (timestamps[index] if timestamps and index < len(timestamps) else None) or _now()
        content = message.get("content") or []
        message_id = message.get("tracking_id") or f"m{index}"
        role = message.get("role")
        for block_index, block in enumerate(content):
            item_id = message_id if len(content) == 1 else f"{message_id}-{block_index}"
            if "text" in block:
                if block["text"]:
                    items.append({"type": "message", "role": "assistant" if role == "assistant" else "user",
                                  "content": block["text"], "id": item_id, "timestamp": when})
            elif "toolUse" in block:
                use = block["toolUse"]
                arguments = use.get("input")
                items.append({"type": "function_call", "call_id": use["toolUseId"], "name": use["name"],
                              "arguments": arguments if isinstance(arguments, str) else _json(arguments or {}),
                              "timestamp": when})
            elif "toolResult" in block:
                result = block["toolResult"]
                items.append({"type": "function_call_output", "call_id": result["toolUseId"],
                              "output": _result_text(result.get("content") or []), "timestamp": when})
            elif "reasoningContent" in block:
                text = (block["reasoningContent"].get("reasoningText") or {}).get("text")
                if text:
                    items.append({"type": "reasoning", "content": text, "id": item_id, "timestamp": when})
            # Images, documents, videos, cache points, citations, guard content
            # and redacted reasoning carry no conversation text.
    return items


def _with_context(base: list[dict[str, Any]] | None, context: str) -> list[dict[str, Any]]:
    """The caller's system prompt blocks plus one text block (cache points stay put)."""
    return [*(base or []), {"text": context}]


@functools.cache
def _plugin_class() -> type:
    plugins = _sdk("plugin", "strands.plugins")
    hooks = _sdk("plugin", "strands.hooks")

    # strands-agents is optional and imported at call time, so its base class is Any here.
    class AgentContextPlugin(plugins.Plugin):  # type: ignore[misc,name-defined]
        """Memory tools, per-invocation context and ingestion for one conversation."""

        name = PLUGIN_NAME

        def __init__(self, adapter: StrandsAdapter, session_id: str, owner_id: str | None,
                     auth: PerCallAuth, formatter: ContextFormatter | None,
                     valid_pack_ids: list[str] | None, context_pack_tool: bool) -> None:
            super().__init__()
            self._adapter = adapter
            self._session_id = session_id
            self._owner_id = owner_id
            self._auth = auth
            self._formatter = formatter
            self._packs = context_pack_tool
            self._agent_tools = (adapter.default_tools(session_id, owner_id, valid_pack_ids=valid_pack_ids,
                                                       auth=auth)
                                 if context_pack_tool
                                 else [adapter.make_context_retrieval_tool(session_id, owner_id, auth=auth)])
            # tracking id (or position) -> (message, when it was added). A
            # replaced message keeps its place and first time.
            self._turn: dict[str, tuple[Any, str]] = {}
            self._base: list[dict[str, Any]] | None = None
            self._applied: list[dict[str, Any]] | None = None
            self._loop: asyncio.AbstractEventLoop | None = None

        @property
        def tools(self) -> list[Any]:
            return list(self._agent_tools)

        def init_agent(self, agent: Any) -> None:
            agent.add_hook(self._before, hooks.BeforeInvocationEvent)
            agent.add_hook(self._added, hooks.MessageAddedEvent)
            agent.add_hook(self._updated, hooks.MessageUpdatedEvent)
            agent.add_hook(self._after, hooks.AfterInvocationEvent)

        async def _before(self, event: Any) -> None:
            self._turn = {}
            loop = asyncio.get_running_loop()
            if self._loop is not None and loop is not self._loop:
                logger.warning("[Strands] invocation on a new event loop [session=%s]; use "
                               "invoke_async/stream_async from one loop (agent(...) starts a new "
                               "one per call)", self._session_id[:8])
            self._loop = loop
            agent = event.agent
            current = agent.system_prompt_content
            # An invocation that never reached AfterInvocation left our prompt
            # in place; start from the caller's so context never accumulates.
            if self._applied is not None and current == self._applied:
                current = self._base
            self._base = current
            self._applied = None
            try:
                seeded = await self._adapter.seeded_context(self._session_id, self._owner_id, self._auth,
                                                            self._formatter)
                packs = (await self._adapter.context_pack_block(self._session_id, self._owner_id,
                                                                self._auth)
                         if self._packs else "")
            except Exception:  # Agent Memory must never fail the invocation
                logger.warning("[Strands] context seeding failed [session=%s]; continuing without it",
                               self._session_id[:8], exc_info=True)
                return
            context = "\n\n".join(part for part in (seeded, packs) if part)
            if context:
                self._applied = _with_context(current, context)
                agent.system_prompt = self._applied

        def _added(self, event: Any) -> None:
            key = event.message.get("tracking_id") or f"untracked-{len(self._turn)}"
            self._turn[key] = (event.message, self._turn[key][1] if key in self._turn else _now())

        def _updated(self, event: Any) -> None:
            if event.tracking_id in self._turn:
                self._turn[event.tracking_id] = (event.message, self._turn[event.tracking_id][1])

        async def _after(self, event: Any) -> None:
            agent = event.agent
            if self._applied is not None and agent.system_prompt_content == self._applied:
                agent.system_prompt = self._base
            self._applied = None
            collected = list(self._turn.values())
            self._turn = {}
            if not collected:
                return
            try:
                await self._adapter.push(self._session_id, [m for m, _ in collected],
                                         timestamps=[at for _, at in collected],
                                         owner_id=self._owner_id, auth=self._auth)
            except Exception:  # ingestion is best-effort: never fail the invocation
                logger.warning("[Strands] ingest failed [session=%s]", self._session_id[:8], exc_info=True)

    return AgentContextPlugin


class StrandsAdapter(ItemsAdapterBase):
    """AWS Strands Agents adapter — one instance per process, serving N users and sessions.

    Holds no credentials: ``plugin``, ``push``, ``default_tools``,
    ``get_context``, ... take the end user's ``auth=`` (``ContextAuth`` /
    ``ApiKeyAuth`` with ``aid`` and ``xid``, or a signed-in
    ``UserContextAuth``). See :class:`ItemsAdapterBase` for the constructor
    options.
    """

    framework_name = "Strands"

    def __init__(self, agent_id: str, **kwargs: Any) -> None:
        if importlib.util.find_spec(_SDK_MODULE) is None:
            warnings.warn(
                f"strands-agents is not installed. StrandsAdapter.plugin() / default_tools() "
                f"will fail until you install it:\n\n    {_SDK_INSTALL_HINT}\n",
                stacklevel=2,
            )
        super().__init__(agent_id, **kwargs)

    # ─── One-line wiring ──────────────────────────────────────────

    def plugin(
        self,
        session_id: str,
        owner_id: str | None = None,
        *,
        auth: PerCallAuth | None = None,
        formatter: ContextFormatter | None = None,
        valid_pack_ids: list[str] | None = None,
        context_pack_tool: bool = True,
    ) -> Any:
        """A Strands ``Plugin`` bound to one conversation and user: the memory
        tools, the conversation's context and the context-pack catalog in the
        system prompt of each invocation, and one ingest per invocation.
        Agent Memory failures are logged and never fail the agent.

        Pass it when building the conversation's agent:
        ``Agent(..., plugins=[adapter.plugin(sid, auth=auth)])``.
        ``valid_pack_ids`` pins the pack ids this agent advertises (see
        :meth:`make_get_context_pack_tool`); ``context_pack_tool=False``
        leaves out ``get_context_pack`` and the catalog.
        """
        user = self.check_auth(auth)
        if context_pack_tool:
            self.pin_context_packs(valid_pack_ids)
        return _plugin_class()(self, session_id, owner_id, user, formatter, valid_pack_ids,
                               context_pack_tool)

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
        ``recall_customer_context`` and ``get_context_pack``."""
        return [
            self.make_context_retrieval_tool(session_id, owner_id, auth=auth),
            self.make_get_context_pack_tool(list(valid_pack_ids or []), session_id, owner_id, auth=auth),
        ]

    def make_context_retrieval_tool(self, session_id: str | None = None, owner_id: str | None = None, *,
                                    auth: PerCallAuth | None = None) -> Any:
        """``recall_customer_context`` as a Strands tool, bound to one
        conversation and user so the model never passes a customer id."""
        sdk = _sdk("make_context_retrieval_tool")
        user = self.check_auth(auth)
        adapter = self

        async def recall_customer_context(topic: str = "") -> str:
            return await adapter.recall(session_id, owner_id, user, topic)

        recall_customer_context.__doc__ = f"""Recall.

        Args:
            topic: {RECALL_TOPIC_DESCRIPTION}
        """
        return sdk.tool(name=RECALL_TOOL_NAME, description=RECALL_TOOL_DESCRIPTION)(recall_customer_context)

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
        """``get_context_pack`` as a Strands tool (the official adapters' pack
        read): one named context pack for this conversation's owner.
        ``valid_pack_ids`` are the catalog until a server catalog loads;
        ``param_defaults`` are merged into every call's ``params``. Never
        raises (see :meth:`ItemsAdapterBase.answer_context_pack`)."""
        sdk = _sdk("make_get_context_pack_tool")
        user = self.check_auth(auth)
        self.pin_context_packs(valid_pack_ids)
        adapter = self

        async def get_context_pack(
            context_pack_id: str, params: str = "", context_pack_version: int | None = None,
        ) -> str:
            return await adapter.answer_context_pack(
                session_id, owner_id, user, context_pack_id, params, context_pack_version,
                param_defaults=param_defaults, timeout=timeout,
            )

        get_context_pack.__doc__ = f"""Get a context pack.

        Args:
            context_pack_id: {CONTEXT_PACK_ID_DESCRIPTION}
            params: {CONTEXT_PACK_PARAMS_DESCRIPTION}
            context_pack_version: {CONTEXT_PACK_VERSION_DESCRIPTION}
        """
        return sdk.tool(name=GET_CONTEXT_PACK_TOOL_NAME,
                        description=GET_CONTEXT_PACK_TOOL_DESCRIPTION)(get_context_pack)

    # ─── Ingestion ────────────────────────────────────────────────

    def snapshot(
        self,
        session_id: str,
        messages: Any = None,
        *,
        owner_id: str | None = None,
        interaction_id: str | None = None,
    ) -> list[Record]:
        """Records for Strands messages (``agent.messages`` or a slice). Pure."""
        return self.snapshot_items(session_id, items_from_messages(list(messages or [])),
                                   owner_id=owner_id, interaction_id=interaction_id)

    async def push(
        self,
        session_id: str,
        messages: Sequence[Any],
        *,
        timestamps: Sequence[str | None] | None = None,
        owner_id: str | None = None,
        interaction_id: str | None = None,
        auth: PerCallAuth | None = None,
    ) -> None:
        """Post messages as one turn (``interaction_id`` defaults to a new
        id). The plugin calls this once per invocation; call it yourself for
        a stored history (a re-push writes again: nothing is deduped)."""
        await self.push_items(session_id, items_from_messages(list(messages), timestamps),
                              owner_id=owner_id, interaction_id=interaction_id or uuid.uuid4().hex,
                              auth=auth)


__all__ = ["PLUGIN_NAME", "StrandsAdapter", "items_from_messages"]
