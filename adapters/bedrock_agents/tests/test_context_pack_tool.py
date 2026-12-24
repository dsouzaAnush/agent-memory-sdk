# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""get_context_pack as a RETURN_CONTROL function: the shared contract every official adapter passes."""
from __future__ import annotations

import json
from unittest.mock import AsyncMock

import pytest
from agentic_context_bedrock_agents import (
    ACTION_GROUP,
    CONTEXT_ATTRIBUTE,
    CONTEXT_PACK_INSTRUCTION,
    BedrockAgentsAdapter,
)

from ._auth import ctx_auth
from .test_adapter import FakeRuntime, chunk, function_input, return_control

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
        self.adapter = BedrockAgentsAdapter(self.agent_id, owner_type="individual",
                                            context_pack_catalog_ttl_s=900.0)

    def set_pack_response(self, return_value=None, *, raises=None) -> None:
        self.retrieval.get_context_pack = AsyncMock(return_value=return_value, side_effect=raises)

    def pack_versions(self) -> dict[str, int]:
        return self.adapter._beacon._catalog_for(None).versions

    def catalog_block(self) -> str:
        return self.adapter._beacon._catalog_for(None).block

    def make_tool(self, pack_ids):
        self.adapter.pin_context_packs(pack_ids)
        return "get_context_pack"

    async def invoke(self, tool, **args) -> dict:
        # Bedrock sends every parameter value as a string.
        strings = {k: str(v) for k, v in args.items()}
        invocation = function_input(ACTION_GROUP, tool, **strings)["functionInvocationInput"]
        result = await self.adapter._answer(invocation, self.conversation_id, None, AUTH)
        return json.loads(result["functionResult"]["responseBody"]["TEXT"]["body"])

    async def load_catalog(self, packs) -> None:
        self.retrieval.get_context_pack_list = AsyncMock(return_value={"contextPacks": packs})
        self.adapter._beacon._catalog_for(None).fetched_at = None
        await self.adapter.context_pack_block(self.conversation_id, None, AUTH)


@pytest.fixture
def pack_harness(mock_async_clients) -> _Harness:
    return _Harness(mock_async_clients)


class TestContextPackContract(ContextPackToolContract):
    pass


async def test_invoke_sends_the_catalog_and_answers_pack_calls(mock_async_clients) -> None:
    retrieval = mock_async_clients["retrieval"]
    retrieval.get_context_pack = AsyncMock(return_value=PACK)
    retrieval.get_context_pack_list = AsyncMock(return_value={"contextPacks": [
        {"contextPackId": "PlanRules", "description": "Plan rules", "version": 4}]})
    runtime = FakeRuntime(
        [return_control("inv-1", function_input(ACTION_GROUP, "get_context_pack",
                                                context_pack_id="PlanRules", context_pack_version="4"))],
        [chunk("Your deductible is 500.")],
    )
    adapter = BedrockAgentsAdapter("bot", client=runtime, bedrock_agent_id="AGENT1234",
                                   bedrock_agent_alias_id="ALIAS1234", context_mode="manual")

    turn = await adapter.invoke("Deductible?", session_id="ses-1", auth=ctx_auth("alice", aid="bot"))
    await adapter.close()

    assert turn.text == "Your deductible is 500."
    first, second = runtime.requests
    assert '"version": 4' in first["sessionState"]["promptSessionAttributes"][CONTEXT_ATTRIBUTE]
    [result] = second["sessionState"]["returnControlInvocationResults"]
    assert json.loads(result["functionResult"]["responseBody"]["TEXT"]["body"])["status"] == "ok"
    args, kwargs = retrieval.get_context_pack.call_args
    assert args[:4] == ("ses-1", "alice", "bot", "PlanRules")
    assert kwargs["context_pack_version"] == 4


async def test_a_non_integer_version_is_refused(mock_async_clients) -> None:
    adapter = BedrockAgentsAdapter("bot")
    adapter.pin_context_packs(["PlanRules"])
    invocation = function_input(ACTION_GROUP, "get_context_pack", context_pack_id="PlanRules",
                                context_pack_version="latest")["functionInvocationInput"]

    result = await adapter._answer(invocation, "ses-1", None, AUTH)

    assert json.loads(result["functionResult"]["responseBody"]["TEXT"]["body"])["status"] == "invalid_version"
    await adapter.close()
