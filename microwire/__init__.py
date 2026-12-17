"""Microwire — compact text wire protocol engine.

Public API:
    parse, serialize, AgentProfile, Refs, choose_mode, apply_policy,
    analyze, meaning_from_model, transpile.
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
from .transpile import (
    Analysis,
    Meaning,
    TranspileResult,
    analyze,
    meaning_from_model,
    transpile,
)

__version__ = "0.1.0"

__all__ = [
    "AgentProfile",
    "Analysis",
    "ArtifactStore",
    "InMemoryMemoryStore",
    "InMemoryStore",
    "KNOWN_KEYS",
    "MODES",
    "Meaning",
    "MemoryStore",
    "OPERATORS",
    "PRIORITIES",
    "ParseResult",
    "RefError",
    "Refs",
    "ResolvedRef",
    "TranspileResult",
    "WireHeader",
    "WirePacket",
    "WireTable",
    "analyze",
    "apply_policy",
    "choose_mode",
    "format_issue",
    "meaning_from_model",
    "parse",
    "serialize",
    "transpile",
]
