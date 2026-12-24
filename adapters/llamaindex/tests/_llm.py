# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""A scripted LlamaIndex function-calling LLM: each call answers with the next step."""
from __future__ import annotations

from typing import Any

from llama_index.core.base.llms.types import ChatMessage, ToolCallBlock
from llama_index.core.llms.mock import MockFunctionCallingLLM


def call(tool: str, args: dict[str, Any], call_id: str = "call-1") -> ChatMessage:
    return ChatMessage(role="assistant", blocks=[ToolCallBlock(tool_call_id=call_id, tool_name=tool,
                                                               tool_kwargs=args)])


def final(answer: str) -> ChatMessage:
    return ChatMessage(role="assistant", content=answer)


class ScriptedLLM(MockFunctionCallingLLM):
    """Answers each call with the next step and records the messages it saw."""

    seen: list[list[ChatMessage]] = []


def scripted(*steps: ChatMessage) -> ScriptedLLM:
    queue = list(steps)
    llm = ScriptedLLM()
    llm.seen = []

    def respond(messages: Any, **kwargs: Any) -> ChatMessage:
        llm.seen.append(list(messages))
        return queue.pop(0)

    llm.response_generator = respond
    return llm


def system_text(messages: list[ChatMessage]) -> str:
    return "\n".join(m.content or "" for m in messages if m.role == "system")
