# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""A scripted Strands model: each call streams the next step's blocks."""
from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

from strands.models.model import Model


def text(value: str) -> tuple[str, Any]:
    return ("text", value)


def reasoning(value: str) -> tuple[str, Any]:
    return ("reasoning", value)


def tool_use(tool_use_id: str, name: str, args: dict[str, Any]) -> tuple[str, Any]:
    return ("tool", (tool_use_id, name, args))


class ScriptedModel(Model):
    """Records what each model call saw (system prompt, tool names)."""

    def __init__(self, *steps: list[tuple[str, Any]]) -> None:
        self.steps = list(steps)
        self.calls: list[dict[str, Any]] = []

    def update_config(self, **model_config: Any) -> None:
        pass

    def get_config(self) -> dict[str, Any]:
        return {}

    async def structured_output(self, *args: Any, **kwargs: Any) -> AsyncIterator[Any]:
        raise NotImplementedError
        yield

    async def stream(self, messages: Any, tool_specs: Any = None, system_prompt: str | None = None,
                     **kwargs: Any) -> AsyncIterator[Any]:
        self.calls.append({
            "system_prompt": system_prompt,
            "system_prompt_content": kwargs.get("system_prompt_content"),
            "tools": [spec["name"] for spec in tool_specs or []],
            "tool_specs": tool_specs or [],
        })
        step = self.steps.pop(0)
        yield {"messageStart": {"role": "assistant"}}
        for kind, value in step:
            if kind == "text":
                yield {"contentBlockDelta": {"delta": {"text": value}}}
            elif kind == "reasoning":
                yield {"contentBlockDelta": {"delta": {"reasoningContent": {"text": value}}}}
            else:
                tool_use_id, name, args = value
                yield {"contentBlockStart": {"start": {"toolUse": {"toolUseId": tool_use_id, "name": name}}}}
                yield {"contentBlockDelta": {"delta": {"toolUse": {"input": json.dumps(args)}}}}
            yield {"contentBlockStop": {}}
        stop = "tool_use" if any(kind == "tool" for kind, _ in step) else "end_turn"
        yield {"messageStop": {"stopReason": stop}}
