# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""One LlamaIndexAdapter serves many users (ContextAuth and UserContextAuth)."""
from __future__ import annotations

import pytest
from agentic_context_llamaindex import LlamaIndexAdapter
from llama_index.core.agent.workflow import FunctionAgent

from ._llm import final, scripted

pytest.register_assert_rewrite("shared_adapter_contract")
from shared_adapter_contract import AGENT_ID, SharedAdapterContract  # noqa: E402


class _Harness:
    adapter_cls = LlamaIndexAdapter

    def make_adapter(self) -> LlamaIndexAdapter:
        return LlamaIndexAdapter(AGENT_ID, context_mode="manual")

    async def open(self, adapter: LlamaIndexAdapter) -> None:
        pass

    async def close(self, adapter: LlamaIndexAdapter) -> None:
        await adapter.close()

    async def turn(self, adapter: LlamaIndexAdapter, session_id: str, auth) -> None:
        await adapter.get_context(session_id, auth=auth)
        agent = FunctionAgent(llm=scripted(final("hi")), tools=adapter.default_tools())
        await adapter.run(agent, "hello", session_id=session_id, auth=auth)

    def live(self, adapter: LlamaIndexAdapter):
        return adapter._beacon._users.live()

    def shared_http(self, adapter: LlamaIndexAdapter):
        return adapter._beacon._users._http


class TestLlamaIndexSharedAdapter(SharedAdapterContract):
    @pytest.fixture
    def shared_harness(self):
        return _Harness()
