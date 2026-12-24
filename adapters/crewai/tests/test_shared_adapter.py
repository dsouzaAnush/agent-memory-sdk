# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""One CrewAIAdapter serves many users (ContextAuth and UserContextAuth)."""
from __future__ import annotations

import pytest
from agentic_context_crewai import CrewAIAdapter
from crewai import Agent

from ._llm import final, scripted

pytest.register_assert_rewrite("shared_adapter_contract")
from shared_adapter_contract import AGENT_ID, SharedAdapterContract  # noqa: E402


class _Harness:
    adapter_cls = CrewAIAdapter

    def make_adapter(self) -> CrewAIAdapter:
        return CrewAIAdapter(AGENT_ID, context_mode="manual")

    async def open(self, adapter: CrewAIAdapter) -> None:
        pass

    async def close(self, adapter: CrewAIAdapter) -> None:
        await adapter.close()

    async def turn(self, adapter: CrewAIAdapter, session_id: str, auth) -> None:
        await adapter.get_context(session_id, auth=auth)
        agent = Agent(role="Support", goal="Help.", backstory="Brief.", llm=scripted(final("hi")),
                      tools=adapter.default_tools(), verbose=False)
        await adapter.kickoff(agent, "hello", session_id=session_id, auth=auth)

    def live(self, adapter: CrewAIAdapter):
        return adapter._beacon._users.live()

    def shared_http(self, adapter: CrewAIAdapter):
        return adapter._beacon._users._http


class TestCrewAISharedAdapter(SharedAdapterContract):
    @pytest.fixture
    def shared_harness(self):
        return _Harness()
