"""Microwire — compact text wire protocol engine.

Public API:
    parse, serialize, AgentProfile, Refs, choose_mode, apply_policy,
    analyze, meaning_from_model, transpile, ThreadLedger,
    profile_to_packet, profile_from_packet, humanize,
    TEST_PREFIXES, is_test_message, strip_prefix, incoming,
    packet_to_agent_prompt.
"""

from __future__ import annotations

from .types import (
    AgentProfile,
    KNOWN_KEYS,
    MODES,
    OPERATORS,
    PRIORITIES,
    TERMINAL_OPS,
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
from .thread import ThreadLedger
from .card import profile_from_packet, profile_to_packet
from .transpile import (
    Analysis,
    Meaning,
    TranspileResult,
    analyze,
    meaning_from_model,
    transpile,
)
from .humanize import humanize
from .harness import (
    TEST_PREFIXES,
    incoming,
    is_test_message,
    packet_to_agent_prompt,
    strip_prefix,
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
    "TERMINAL_OPS",
    "TEST_PREFIXES",
    "ThreadLedger",
    "TranspileResult",
    "WireHeader",
    "WirePacket",
    "WireTable",
    "analyze",
    "apply_policy",
    "choose_mode",
    "format_issue",
    "humanize",
    "incoming",
    "is_test_message",
    "meaning_from_model",
    "packet_to_agent_prompt",
    "parse",
    "profile_from_packet",
    "profile_to_packet",
    "serialize",
    "strip_prefix",
    "transpile",
]
