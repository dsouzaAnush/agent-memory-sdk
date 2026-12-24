# Copyright (c) 2026, Salesforce, Inc.,
# All rights reserved.
# For full license text, see the LICENSE.txt file

"""LlamaIndex adapter for agent-context-sdk.

Public surface: LlamaIndexAdapter (``run`` for one agent or workflow turn, the
memory tools, and ``push`` / ``snapshot`` for turns you ingest yourself).
"""
from __future__ import annotations

from agentic_context import CONTEXT_PACK_INSTRUCTION, CONTEXT_PACK_TIMEOUT_S
from agentic_context import __version__ as __version__  # one version for the whole wheel

from .adapter import LlamaIndexAdapter

__all__ = ["CONTEXT_PACK_INSTRUCTION", "CONTEXT_PACK_TIMEOUT_S", "LlamaIndexAdapter"]
