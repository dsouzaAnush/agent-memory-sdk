# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""Shared base for adapters whose transcripts map to Responses API items.

Pydantic AI, Semantic Kernel and Bedrock Agents each describe a turn as user
text, assistant text, reasoning, tool calls and tool results — the same
vocabulary as Responses items. Those adapters translate their framework's
objects into items and hand them to an internal :class:`OpenAIAdapter`, so
the Beacon side (per-call ``auth=``, one connection per auth, owner checks,
lifecycle, record mapping) is exactly the OpenAI adapter's, not a copy.

Subclasses set ``framework_name`` (Beacon's ``AiAgentType`` label and the
log prefix) and add the framework wiring. This module never imports a
framework SDK.
"""
from __future__ import annotations

import json
import logging
import warnings
from collections.abc import Callable
from typing import Any

from agentic_context import (
    CONTEXT_PACK_TIMEOUT_S,
    CONTEXT_PACK_VERSION_GUIDANCE,
    Capabilities,
    Record,
    patch_pack_version_in_catalog,
    version_mismatch_entry,
)
from agentic_context._connections import PerCallAuth, require_auth
from agentic_context.retrieval import (
    context_pack_params,
    is_pack_removed_error,
    pack_ok_result,
    pack_removed_result,
    resolve_pack_version,
)

from .adapter import OpenAIAdapter

logger = logging.getLogger(__name__)

RECALL_TOOL_NAME = "recall_customer_context"
RECALL_TOOL_DESCRIPTION = (
    "Look up what we already know about this customer from past "
    "conversations (cross-session memory). Call this when answering would "
    "benefit from memory the current conversation hasn't covered yet — the "
    "customer's plan or account details, issues raised before, stated "
    "preferences, or anything they'd expect you to remember. You do NOT need "
    "to call it for small talk or when the current conversation already holds "
    "the answer."
)
RECALL_TOPIC_DESCRIPTION = "Optional hint for what you are reaching for (logged for audit only)."

# The pack tool every official adapter offers, word for word (OpenAI's).
GET_CONTEXT_PACK_TOOL_NAME = "get_context_pack"
GET_CONTEXT_PACK_TOOL_DESCRIPTION = (
    "Retrieve one named context pack for the current subject. "
    "This is the same read as getContext(contextPack).\n\n"
    "The \"[Available context packs]\" block lists each pack's "
    "description and its data needs. If a pack or one of its data "
    "needs would help answer the user's question, call this tool "
    "with that pack's id as `context_pack_id`.\n\n"
    "Pass parameter values in `params`, a JSON object whose keys "
    "are the parameter names from those data needs. Use values "
    "you can determine from the conversation. If you cannot "
    "determine a value, ask the user, or omit that key. Do not "
    "invent a value and do not send an empty string. A data need "
    "that declares an omitted parameter may be absent from the "
    "result; answer from the data needs that did return.\n\n"
    + CONTEXT_PACK_VERSION_GUIDANCE
)
CONTEXT_PACK_ID_DESCRIPTION = "The pack's id from the [Available context packs] block."
CONTEXT_PACK_PARAMS_DESCRIPTION = (
    "JSON object of parameter values, keyed by the parameter names in the pack's data needs."
)
CONTEXT_PACK_VERSION_DESCRIPTION = "The pack's `version` from the catalog, when it lists one."

ContextFormatter = Callable[[dict[str, Any]], str]


def default_context_formatter(context_payload: dict[str, Any]) -> str:
    """Beacon context as a prompt block (the Claude adapter's format)."""
    user_context = context_payload.get("userContext") or []
    if not user_context:
        return ""
    lines = ["[Context from prior conversations]"]
    for entry in user_context:
        content = entry.get("entry", "")
        if isinstance(content, dict):
            content = json.dumps(content, indent=2)
        lines.append(f"- [{entry.get('sourceType', 'Unknown')}] {content}")
    return "\n".join(lines)


def _not_ready(message: str) -> str:
    return json.dumps({"status": "not_ready", "message": message}, indent=2)


def _envelope(payload: dict[str, Any]) -> str:
    return json.dumps(payload, indent=2)


class ItemsAdapterBase:
    """One instance per agent, serving every user; every Beacon call takes
    that user's ``auth=`` (as on :class:`OpenAIAdapter`).

    Args:
        agent_id: Beacon registered agent ID.
        dataspace: Beacon dataspace (``CDP_DATASPACE``, then ``"default"``).
        owner_type: Override the Beacon owner type (defaults per auth class).
        context_mode: ``"auto"`` reads FAST context once per conversation and
            adds it to the agent's instructions on every turn; ``"manual"``
            never injects (the recall tool still works).
        context_formatter: ``callable(context_payload) -> str`` for the
            injected block.
        agent_participant_variable: Full override for Beacon's
            ``AiAgentParticipant`` label (default: ``AiAgentType`` =
            ``framework_name``).
        context_pack_catalog_ttl_s: Seconds the context-pack catalog is
            reused before a mid-session refetch. ``None`` (default) fetches
            it only when a session opens; ``0`` refetches every turn.
    """

    framework_name = "Custom"
    capabilities = Capabilities(working=True, persistent=False)

    def __init__(
        self,
        agent_id: str,
        *,
        dataspace: str | None = None,
        owner_type: str | None = None,
        context_mode: str = "auto",
        context_formatter: ContextFormatter | None = None,
        agent_participant_variable: dict[str, Any] | None = None,
        context_pack_catalog_ttl_s: float | None = None,
    ) -> None:
        self.agent_id = agent_id
        if agent_participant_variable is None:
            agent_participant_variable = {
                "AiAgentType": self.framework_name,
                "AiAgentApiName": agent_id,
                "AiAgentVersionApiName": "v1",
                "AiAgentTemplateApiName": "default",
            }
        with warnings.catch_warnings():
            # The inner adapter only carries Beacon traffic; it never needs
            # the OpenAI Agents SDK its constructor checks for.
            warnings.simplefilter("ignore")
            self._beacon = OpenAIAdapter(
                agent_id,
                dataspace=dataspace,
                owner_type=owner_type,
                use_async=True,
                # Seeding is ours (into instructions); the inner auto-seed
                # would only warm a cache for a tool we don't use.
                context_mode="manual",
                agent_participant_variable=agent_participant_variable,
                context_pack_catalog_ttl_s=context_pack_catalog_ttl_s,
            )
        self._context_mode = "auto"
        self.set_context_mode(context_mode)
        self._formatter = context_formatter or default_context_formatter
        # (session_id, id(auth)) -> formatted block; read once per conversation.
        self._seeds: dict[tuple[str, int], str] = {}

    # ─── Context mode ─────────────────────────────────────────────

    @property
    def context_mode(self) -> str:
        return self._context_mode

    def set_context_mode(self, mode: str) -> None:
        mode = (mode or "").strip().lower()
        if mode not in ("auto", "manual"):
            raise ValueError(f"context_mode must be 'auto' or 'manual', got {mode!r}")
        self._context_mode = mode

    # ─── Beacon (delegated) ───────────────────────────────────────

    def snapshot_items(
        self,
        session_id: str,
        items: list[dict[str, Any]],
        *,
        owner_id: str | None = None,
        interaction_id: str | None = None,
    ) -> list[Record]:
        """Records for Responses items (pure; no Beacon call)."""
        return self._beacon.snapshot(session_id, items=items, owner_id=owner_id, interaction_id=interaction_id)

    async def push_items(
        self,
        session_id: str,
        items: list[dict[str, Any]],
        *,
        owner_id: str | None = None,
        interaction_id: str | None = None,
        auth: PerCallAuth | None = None,
    ) -> None:
        """Post one turn's items (lifecycle is lazy, as in ``OpenAIAdapter.push``)."""
        if items:
            await self._beacon.push(
                session_id, items=items, owner_id=owner_id, interaction_id=interaction_id, auth=auth,
            )

    async def start_session(self, session_id: str | None = None, *, owner_id: str | None = None,
                            title: str = "", auth: PerCallAuth | None = None) -> dict[str, str]:
        return await self._beacon.start_session(session_id, owner_id=owner_id, title=title, auth=auth)

    async def get_context(self, session_id: str | None = None, *, owner_id: str | None = None,
                          auth: PerCallAuth | None = None) -> dict[str, Any] | None:
        return await self._beacon.get_context(session_id, owner_id=owner_id, auth=auth)

    async def get_session(self, session_id: str | None = None, *, owner_id: str | None = None,
                          auth: PerCallAuth | None = None) -> dict[str, Any] | None:
        return await self._beacon.get_session(session_id, owner_id=owner_id, auth=auth)

    async def get_context_pack(
        self,
        session_id: str,
        context_pack: str,
        *,
        params: dict[str, Any] | None = None,
        owner_id: str | None = None,
        context_pack_version: int | None = None,
        auth: PerCallAuth | None = None,
    ) -> dict[str, Any]:
        """Read one named context pack for this user's conversation (preview).

        The owner comes from ``auth`` (as in :meth:`push`), never from a
        model or a caller's request body; bind identity ``params`` from your
        verified user, too. Beacon errors raise.
        """
        sid, owner, conn = await self._beacon._resolve(session_id, owner_id, auth, fallback=False)
        return await conn.retrieval.get_context_pack(
            sid or session_id, owner, self.agent_id, context_pack,
            params=params, owner_type=conn.owner_type, context_pack_version=context_pack_version,
        )

    async def list_sessions(self, owner_id: str | None = None, *,
                            auth: PerCallAuth | None = None) -> list[dict[str, Any]]:
        return await self._beacon.list_sessions(owner_id, auth=auth)

    async def release(self, auth: PerCallAuth) -> None:
        """Close this user's connection (final for that auth object)."""
        for key in [k for k in self._seeds if k[1] == id(auth)]:
            del self._seeds[key]
        await self._beacon.release(auth)

    async def end_session(self, session_id: str) -> None:
        """Forget a finished conversation locally (no Beacon call)."""
        for key in [k for k in self._seeds if k[0] == session_id]:
            del self._seeds[key]
        await self._beacon.end_session(session_id)

    async def close(self) -> None:
        """Drain deliveries and close every connection (at app shutdown)."""
        self._seeds.clear()
        await self._beacon.close()

    async def get_context_pack_instruction(
        self, session_id: str, *, auth: PerCallAuth | None = None,
    ) -> str:
        """The context-pack instruction pinned for ``session_id`` (as on
        every official adapter). :meth:`context_pack_block` already adds it,
        so most integrations never call this."""
        return await self._beacon.get_context_pack_instruction(session_id, auth=auth)

    # ─── Shared memory behaviour ──────────────────────────────────

    def check_auth(self, auth: PerCallAuth | None) -> PerCallAuth:
        """Fail fast at wiring time on a missing or released auth."""
        user = require_auth(auth, type(self).__name__)
        self._beacon._users.check_usable(user)
        return user

    async def seeded_context(
        self, session_id: str, owner_id: str | None, auth: PerCallAuth,
        formatter: ContextFormatter | None = None,
    ) -> str:
        """The conversation's FAST context block ("" in manual mode or on any
        failure). Read once per (session, auth); later turns reuse it."""
        if self._context_mode != "auto":
            return ""
        key = (session_id, id(auth))
        if key not in self._seeds:
            try:
                payload = await self._beacon.get_context(session_id, owner_id=owner_id, auth=auth)
                self._seeds[key] = (formatter or self._formatter)(payload or {}) if payload else ""
            except Exception:
                logger.warning("[%s] context seeding failed [session=%s]; continuing without it",
                               self.framework_name, session_id[:8], exc_info=True)
                return ""
        return self._seeds[key]

    # ─── Context packs (the official adapters' get_context_pack) ──

    def pin_context_packs(self, valid_pack_ids: list[str] | None) -> None:
        """Pin the pack ids this agent advertises (``valid_pack_ids`` on the
        official adapters' ``make_get_context_pack_tool``).

        They are the catalog until a server catalog fetch replaces it, so a
        tools-only integration still has a working pack tool. One adapter
        holds one pinned set: a different second set raises ``RuntimeError``
        (build a second adapter for a second agent). ``None`` or ``[]`` leaves
        the pins as they are.
        """
        beacon = self._beacon
        new_pinned = list(valid_pack_ids or [])
        if not new_pinned or new_pinned == beacon._pinned_valid_pack_ids:
            return
        if beacon._pinned_valid_pack_ids:
            raise RuntimeError(
                f"{type(self).__name__} already pins context packs "
                f"{beacon._pinned_valid_pack_ids!r}; pinning {new_pinned!r} would change "
                "the catalog under the first tool. Build a second adapter for a second agent."
            )
        beacon._pinned_valid_pack_ids = new_pinned
        for catalog in beacon._all_catalogs():
            beacon._seed_pinned(catalog)

    async def context_pack_block(
        self, session_id: str, owner_id: str | None, auth: PerCallAuth,
    ) -> str:
        """The context-pack instruction and ``[Available context packs]``
        catalog block for this turn's instructions, exactly as
        ``OpenAIAdapter.instructions_provider`` adds them (catalog fetched at
        each session's first turn, and again once it is older than
        ``context_pack_catalog_ttl_s``). Unlike the FAST context it is added
        in either ``context_mode``, as on the official adapters."""
        provider = self._beacon.instructions_provider("", session_id, owner_id, auth=auth)
        block: str = await provider(None, None)
        return block

    async def answer_context_pack(
        self,
        session_id: str | None,
        owner_id: str | None,
        auth: PerCallAuth,
        context_pack_id: str,
        params: Any = "",
        context_pack_version: Any = None,
        *,
        param_defaults: dict[str, Any] | None = None,
        timeout: float | None = CONTEXT_PACK_TIMEOUT_S,
    ) -> str:
        """The ``get_context_pack`` tool's answer, as on every official
        adapter: ``ok``, ``invalid_pack``, ``invalid_version``,
        ``pack_removed``, ``version_expired`` or ``not_ready``. Never raises.

        The owner comes from ``auth``, never from the model; ids outside the
        catalog (pinned ids until a server catalog loads) are refused without
        a pack read.
        """
        beacon = self._beacon
        name = self.framework_name
        if context_pack_version is not None and (
            isinstance(context_pack_version, bool) or not isinstance(context_pack_version, int)
        ):
            logger.warning("[%s] %s: %r rejected non-integer context_pack_version=%r",
                           name, GET_CONTEXT_PACK_TOOL_NAME, context_pack_id, context_pack_version)
            return _envelope({
                "status": "invalid_version",
                "context_pack_id": context_pack_id,
                "message": (
                    "`context_pack_version` must be an integer from the "
                    "catalog's `version` field. Re-call with the integer "
                    "value, or omit it if the catalog entry has no version."
                ),
            })

        def not_ready(reason: str) -> str:
            logger.info("[%s] %s: %r -> not_ready (%s)",
                        name, GET_CONTEXT_PACK_TOOL_NAME, context_pack_id, reason)
            return _envelope({
                "status": "not_ready",
                "context_pack_id": context_pack_id,
                "message": (
                    "Context pack retrieval is not available in this environment "
                    "yet. Fall back to the context you already have."
                ),
                "detail": reason,
            })

        try:
            sid, owner, conn = await beacon._resolve(session_id, owner_id, auth)
        except (ValueError, RuntimeError):
            # The reason can name owners; keep it out of the model's view.
            logger.info("[%s] %s: no connection for session %r",
                        name, GET_CONTEXT_PACK_TOOL_NAME, session_id, exc_info=True)
            return not_ready("no open connection for this turn")
        if sid is None:
            return not_ready("no session for this owner yet")
        catalog = beacon._catalog_for(conn)
        beacon._seed_pinned(catalog)
        version = resolve_pack_version(context_pack_version, catalog.versions.get(context_pack_id))

        allowed = catalog.allowed_ids
        if context_pack_id in catalog.removed:
            return _envelope(pack_removed_result(context_pack_id, allowed - catalog.removed))
        if not allowed and not catalog.loaded:
            return not_ready("context-pack catalog not loaded yet")
        if context_pack_id not in allowed:
            logger.info("[%s] %s: invalid pack id %r", name, GET_CONTEXT_PACK_TOOL_NAME, context_pack_id)
            return _envelope({
                "status": "invalid_pack",
                "context_pack_id": context_pack_id,
                "valid_pack_ids": sorted(allowed),
                "message": (
                    f"'{context_pack_id}' is not an available context pack. "
                    f"Valid pack ids: {', '.join(sorted(allowed))}."
                ),
            })

        sent = context_pack_params(params, "", dict(param_defaults or {}))
        logger.info("[%s] %s: %r params=%s version=%s",
                    name, GET_CONTEXT_PACK_TOOL_NAME, context_pack_id, sorted(sent), version)
        try:
            payload = await conn.retrieval.get_context_pack(
                sid, owner, self.agent_id, context_pack_id,
                params=sent, owner_type=conn.owner_type,
                context_pack_version=version, timeout=timeout,
            )
        except Exception as exc:
            # Only the exception TYPE reaches the model: its text can carry
            # URLs, tokens or upstream error bodies.
            if is_pack_removed_error(exc):
                beacon._forget_pack(catalog, context_pack_id)
                return _envelope(pack_removed_result(
                    context_pack_id, catalog.allowed_ids - catalog.removed))
            logger.warning("[%s] %s: %r request failed",
                           name, GET_CONTEXT_PACK_TOOL_NAME, context_pack_id, exc_info=True)
            return not_ready(f"request failed: {type(exc).__name__}")

        mismatch = version_mismatch_entry(payload)
        if mismatch is not None:
            latest = mismatch["version"]
            if isinstance(latest, int) and not isinstance(latest, bool):
                catalog.versions[context_pack_id] = latest
            else:
                catalog.versions.pop(context_pack_id, None)
            catalog.block = patch_pack_version_in_catalog(catalog.block, context_pack_id, latest)
            return _envelope({
                "status": "version_expired",
                "context_pack_id": context_pack_id,
                "requested_version": version,
                "latest_version": latest,
                "latest": mismatch["entry"],
                "message": (
                    "The pack has been republished since this agent saw "
                    "the catalog. Review the `latest` description, then "
                    "retry get_context_pack with "
                    "context_pack_version=latest_version if the new data "
                    "needs still cover your plan."
                ),
            })
        return _envelope(pack_ok_result(context_pack_id, payload, version))

    async def recall(
        self, session_id: str | None, owner_id: str | None, auth: PerCallAuth, topic: str = "",
    ) -> str:
        """The recall tool's answer: context JSON, or ``not_ready``. Never raises."""
        try:
            context = await self._beacon.get_context(session_id, owner_id=owner_id, auth=auth)
        except (ValueError, RuntimeError):
            logger.info("[%s] %s: session=%r topic=%r -> not_ready", self.framework_name,
                        RECALL_TOOL_NAME, session_id, topic, exc_info=True)
            return _not_ready("Context recall is not available for this turn — no owner or open connection.")
        except Exception as exc:
            logger.warning("[%s] %s failed: %s", self.framework_name, RECALL_TOOL_NAME, exc)
            return _not_ready("Context recall failed for this turn.")
        logger.info("[%s] %s: session=%r topic=%r -> has_context=%s", self.framework_name,
                    RECALL_TOOL_NAME, session_id, topic, bool(context and context.get("userContext")))
        return json.dumps(context or {"userContext": []}, indent=2)


__all__ = [
    "CONTEXT_PACK_ID_DESCRIPTION",
    "CONTEXT_PACK_PARAMS_DESCRIPTION",
    "CONTEXT_PACK_VERSION_DESCRIPTION",
    "GET_CONTEXT_PACK_TOOL_DESCRIPTION",
    "GET_CONTEXT_PACK_TOOL_NAME",
    "RECALL_TOOL_DESCRIPTION",
    "RECALL_TOOL_NAME",
    "ContextFormatter",
    "ItemsAdapterBase",
    "default_context_formatter",
]
