# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""get_context_pack on Pydantic AI: the shared contract every official adapter passes."""
from __future__ import annotations

import json
from unittest.mock import AsyncMock

import pytest
from agentic_context_pydantic_ai import CONTEXT_PACK_INSTRUCTION, PydanticAIAdapter
from pydantic_ai import Agent
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import FunctionModel

from ._auth import ctx_auth

pytest.register_assert_rewrite("context_pack_contract")
from context_pack_contract import PACK, ContextPackToolContract  # noqa: E402

AUTH = ctx_auth("user@test.com")


class _Harness:
    conversation_id = "conv-1"
    owner_id = "user@test.com"
    agent_id = "test-agent"
    instruction = CONTEXT_PACK_INSTRUCTION

    def __init__(self, clients) -> None:
        self.retrieval = clients["retrieval"]
        self.retrieval.get_context_pack = AsyncMock(return_value=PACK)
        # A TTL lets load_catalog force a refresh past the session's first turn.
        self.adapter = PydanticAIAdapter(self.agent_id, owner_type="individual",
                                         context_pack_catalog_ttl_s=900.0)

    def set_pack_response(self, return_value=None, *, raises=None) -> None:
        self.retrieval.get_context_pack = AsyncMock(return_value=return_value, side_effect=raises)

    def pack_versions(self) -> dict[str, int]:
        return self.adapter._beacon._catalog_for(None).versions

    def catalog_block(self) -> str:
        return self.adapter._beacon._catalog_for(None).block

    def make_tool(self, pack_ids):
        return self.adapter.make_get_context_pack_tool(pack_ids, self.conversation_id, auth=AUTH)

    async def invoke(self, tool, **args) -> dict:
        return json.loads(await tool.function(params="", **args))

    async def load_catalog(self, packs) -> None:
        self.retrieval.get_context_pack_list = AsyncMock(return_value={"contextPacks": packs})
        self.adapter._beacon._catalog_for(None).fetched_at = None
        await self.adapter.context_pack_block(self.conversation_id, None, AUTH)


@pytest.fixture
def pack_harness(mock_async_clients) -> _Harness:
    return _Harness(mock_async_clients)


class TestContextPackContract(ContextPackToolContract):
    pass


async def test_a_run_gets_the_pack_tool_and_catalog(mock_async_clients) -> None:
    retrieval = mock_async_clients["retrieval"]
    retrieval.get_context_pack = AsyncMock(return_value=PACK)
    retrieval.get_context_pack_list = AsyncMock(return_value={"contextPacks": [
        {"contextPackId": "PlanRules", "description": "Plan rules", "version": 4}]})
    adapter = PydanticAIAdapter("bot", context_mode="manual")
    auth = ctx_auth("alice", aid="bot")
    seen = []

    def respond(messages, info):
        seen.append(info)
        if len(seen) == 1:
            return ModelResponse(parts=[ToolCallPart(
                "get_context_pack", {"context_pack_id": "PlanRules"}, tool_call_id="c1")])
        return ModelResponse(parts=[TextPart("Your deductible is 500.")])

    await adapter.run(Agent(FunctionModel(respond)), "Deductible?", session_id="ses-1", auth=auth)
    await adapter.close()

    assert {t.name for t in seen[0].function_tools} == {"recall_customer_context", "get_context_pack"}
    assert "[Available context packs]" in seen[0].instructions
    assert '"version": 4' in seen[0].instructions
    args, kwargs = retrieval.get_context_pack.call_args
    assert args[:4] == ("ses-1", "alice", "bot", "PlanRules")
    assert kwargs["context_pack_version"] == 4
    retrieval.get_context_pack_list.assert_awaited_once()


def test_one_pinned_set_per_adapter(mock_async_clients) -> None:
    adapter = PydanticAIAdapter("bot")
    adapter.make_get_context_pack_tool(["PlanRules"], auth=AUTH)
    adapter.make_get_context_pack_tool(["PlanRules"], auth=AUTH)
    with pytest.raises(RuntimeError, match="second adapter"):
        adapter.make_get_context_pack_tool(["Claims"], auth=AUTH)
