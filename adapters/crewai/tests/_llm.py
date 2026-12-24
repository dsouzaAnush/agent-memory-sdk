# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""A scripted CrewAI LLM: each call answers with the next step (ReAct text)."""
from __future__ import annotations

import json
import os
from typing import Any

from crewai.llms.base_llm import BaseLLM

os.environ.setdefault("CREWAI_TRACING_ENABLED", "false")
os.environ.setdefault("CREWAI_DISABLE_TELEMETRY", "true")
os.environ.setdefault("OTEL_SDK_DISABLED", "true")


def action(tool: str, args: dict[str, Any]) -> str:
    return f"Thought: I need {tool}.\nAction: {tool}\nAction Input: {json.dumps(args)}"


def final(answer: str) -> str:
    return f"Thought: I now know the final answer.\nFinal Answer: {answer}"


class ScriptedLLM(BaseLLM):
    """Records the messages each call saw."""

    steps: list[str] = []
    seen: list[list[dict[str, Any]]] = []

    def call(self, messages: Any, tools: Any = None, callbacks: Any = None, available_functions: Any = None,
             from_task: Any = None, from_agent: Any = None, response_model: Any = None) -> str:
        self.seen.append([dict(m) for m in messages])
        return self.steps.pop(0)

    async def acall(self, *args: Any, **kwargs: Any) -> str:
        return self.call(*args, **kwargs)

    def supports_function_calling(self) -> bool:
        return False


def scripted(*steps: str) -> ScriptedLLM:
    llm = ScriptedLLM(model="scripted")
    llm.steps = list(steps)
    llm.seen = []
    return llm
