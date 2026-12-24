# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""One StrandsAdapter serves many users (ContextAuth and UserContextAuth)."""
from __future__ import annotations

import pytest
from agentic_context_strands import StrandsAdapter
from strands import Agent

from ._model import ScriptedModel, text

pytest.register_assert_rewrite("shared_adapter_contract")
from shared_adapter_contract import AGENT_ID, SharedAdapterContract  # noqa: E402


class _Harness:
    adapter_cls = StrandsAdapter

    def make_adapter(self) -> StrandsAdapter:
        return StrandsAdapter(AGENT_ID, context_mode="manual")

    async def open(self, adapter: StrandsAdapter) -> None:
        pass

    async def close(self, adapter: StrandsAdapter) -> None:
        await adapter.close()

    async def turn(self, adapter: StrandsAdapter, session_id: str, auth) -> None:
        await adapter.get_context(session_id, auth=auth)
        agent = Agent(model=ScriptedModel([text("hi")]), plugins=[adapter.plugin(session_id, auth=auth)],
                      callback_handler=None)
        await agent.invoke_async("hello")

    def live(self, adapter: StrandsAdapter):
        return adapter._beacon._users.live()

    def shared_http(self, adapter: StrandsAdapter):
        return adapter._beacon._users._http


class TestStrandsSharedAdapter(SharedAdapterContract):
    @pytest.fixture
    def shared_harness(self):
        return _Harness()
