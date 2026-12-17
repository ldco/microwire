"""Microwire (A2A-Slim) — compact text wire protocol engine.

Public API:
    parse, serialize, AgentProfile, Refs, choose_mode, apply_policy.
"""

from __future__ import annotations

from .types import (
    AgentProfile,
    KNOWN_KEYS,
    MODES,
    OPERATORS,
    PRIORITIES,
    ParseResult,
    WireHeader,
    WirePacket,
    WireTable,
    format_issue,
)
from .parser import parse
from .serializer import serialize
from .policy import apply_policy, choose_mode
from .refs import (
    ArtifactStore,
    InMemoryMemoryStore,
    InMemoryStore,
    MemoryStore,
    RefError,
    Refs,
    ResolvedRef,
)

__version__ = "0.1.0"

__all__ = [
    "AgentProfile",
    "ArtifactStore",
    "InMemoryMemoryStore",
    "InMemoryStore",
    "KNOWN_KEYS",
    "MODES",
    "MemoryStore",
    "OPERATORS",
    "PRIORITIES",
    "ParseResult",
    "RefError",
    "Refs",
    "ResolvedRef",
    "WireHeader",
    "WirePacket",
    "WireTable",
    "apply_policy",
    "choose_mode",
    "format_issue",
    "parse",
    "serialize",
]
