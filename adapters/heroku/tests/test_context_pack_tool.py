# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""get_context_pack in Heroku's chat() tool loop: the shared contract every official adapter passes."""
from __future__ import annotations

import json
from unittest.mock import AsyncMock

import httpx
import pytest
from agentic_context_heroku import CONTEXT_PACK_INSTRUCTION, GET_CONTEXT_PACK_FUNCTION, HerokuAdapter

from ._auth import ctx_auth
from .test_adapter import Inference, call, completion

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
        self.adapter = HerokuAdapter(self.agent_id, owner_type="individual",
                                     context_pack_catalog_ttl_s=900.0)

    def set_pack_response(self, return_value=None, *, raises=None) -> None:
        self.retrieval.get_context_pack = AsyncMock(return_value=return_value, side_effect=raises)

    def pack_versions(self) -> dict[str, int]:
        return self.adapter._beacon._catalog_for(None).versions

    def catalog_block(self) -> str:
        return self.adapter._beacon._catalog_for(None).block

    def make_tool(self, pack_ids):
        self.adapter.pin_context_packs(pack_ids)
        return GET_CONTEXT_PACK_FUNCTION

    async def invoke(self, tool, **args) -> dict:
        tool_call = call("c1", tool["function"]["name"], {"params": "", **args})
        return json.loads(await self.adapter._call_tool(tool_call, {}, self.conversation_id, None, AUTH))

    async def load_catalog(self, packs) -> None:
        self.retrieval.get_context_pack_list = AsyncMock(return_value={"contextPacks": packs})
        self.adapter._beacon._catalog_for(None).fetched_at = None
        await self.adapter.context_pack_block(self.conversation_id, None, AUTH)


@pytest.fixture
def pack_harness(mock_async_clients) -> _Harness:
    return _Harness(mock_async_clients)


class TestContextPackContract(ContextPackToolContract):
    pass


async def test_chat_offers_and_answers_the_pack_tool(mock_async_clients) -> None:
    retrieval = mock_async_clients["retrieval"]
    retrieval.get_context_pack = AsyncMock(return_value=PACK)
    retrieval.get_context_pack_list = AsyncMock(return_value={"contextPacks": [
        {"contextPackId": "PlanRules", "description": "Plan rules", "version": 4}]})
    api = Inference(
        completion(tool_calls=[call("c1", "get_context_pack", {"context_pack_id": "PlanRules"})]),
        completion("Your deductible is 500."),
    )
    adapter = HerokuAdapter("bot", inference_url="https://us.inference.heroku.com", inference_key="k",
                            model="m", context_mode="manual",
                            client=httpx.AsyncClient(transport=httpx.MockTransport(api)))

    turn = await adapter.chat([{"role": "user", "content": "Deductible?"}], session_id="ses-1",
                              auth=ctx_auth("alice", aid="bot"))
    await adapter.close()

    assert turn.text == "Your deductible is 500."
    first, second = api.body(0), api.body(1)
    assert first["messages"][0]["role"] == "system"
    assert '"version": 4' in first["messages"][0]["content"]
    tool_message = second["messages"][-1]
    assert tool_message["role"] == "tool"
    assert json.loads(tool_message["content"])["status"] == "ok"
    args, kwargs = retrieval.get_context_pack.call_args
    assert args[:4] == ("ses-1", "alice", "bot", "PlanRules")
    assert kwargs["context_pack_version"] == 4


async def test_chat_without_the_pack_tool_skips_the_catalog(mock_async_clients) -> None:
    retrieval = mock_async_clients["retrieval"]
    retrieval.get_context_pack_list = AsyncMock(return_value={"contextPacks": []})
    api = Inference(completion("Hi."))
    adapter = HerokuAdapter("bot", inference_url="https://x", inference_key="k", model="m",
                            context_mode="manual",
                            client=httpx.AsyncClient(transport=httpx.MockTransport(api)))

    await adapter.chat([{"role": "user", "content": "Hi"}], session_id="ses-1",
                       auth=ctx_auth("alice", aid="bot"), context_pack_tool=False)
    await adapter.close()

    assert [t["function"]["name"] for t in api.body(0)["tools"]] == ["recall_customer_context"]
    retrieval.get_context_pack_list.assert_not_awaited()
