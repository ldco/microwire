"""Contract types for the Microwire protocol engine."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Optional

# Protocol canon (SPEC.md v1).
OPERATORS = ("TASK", "CTX", "ABORT", "OK", "ERR", "NEED", "ASK", "SYNC")
MODES = ("min", "std", "safe")
PRIORITIES = (1, 2, 3)

# Direction modes (SPEC.md §2.1): human->machine, machine->human, machine->machine.
DIR_MODES = ("h>m", "m>h", "m>m")
# Fields that only make sense when a human is the source (h>m).
HUMAN_ONLY_KEYS = ("quote", "read", "sig", "tone")
# Human-state scales in !u[...] (0..100, measured by code, not by an LLM).
HUMAN_STATE_KEYS = ("ang", "irr", "sat", "frz", "urg")
# Closed vocabulary for sig:.
SIGNALS = ("caps", "prof", "typo", "burst", "warm")

# Terminal operators close a task branch (SPEC.md §11).
TERMINAL_OPS = ("OK", "ERR", "ABORT")

# Body keys in canonical serialization order (SPEC.md §5).
KNOWN_KEYS = (
    "in",
    "ctx",
    "goal",
    "out",
    "must",
    "no",
    "ref",
    "sum",
    "ask",
    "max",
    "err",
    "quote",
    "read",
    "sig",
    "tone",
    "agent",
    "tier",
    "tables",
)

# Error codes (SPEC.md §8).
E_HEADER = "E_HEADER"
E_TBL = "E_TBL"
E_MISSING = "E_MISSING"
E_REF = "E_REF"
E_SIZE = "E_SIZE"
E_TRUNC = "E_TRUNC"
E_MODE = "E_MODE"
E_U = "E_U"
E_CLOSED = "E_CLOSED"
E_CTX = "E_CTX"

# Warning codes used by the engine.
W_SHIFT = "W_SHIFT"
W_FALLBACK = "W_FALLBACK"
W_UNKNOWN = "W_UNKNOWN"
W_MISSING = "W_MISSING"
W_WEAK_TABLES = "W_WEAK_TABLES"
W_TEXT = "W_TEXT"
W_INLINE = "W_INLINE"
W_REF = "W_REF"


@dataclass
class WireHeader:
    """Packet header: ``@H [v1] from->to #id OP ^prio ~mode``."""

    from_: str = ""
    to: str = ""
    direction: str = "->"
    task_id: str = ""
    op: str = ""
    priority: Optional[int] = 2
    mode: str = ""
    dir_mode: str = ""
    version: int = 1


@dataclass
class WireTable:
    """A ``@tbl`` block. ``name`` is ``None`` for an unnamed table."""

    name: Optional[str] = None
    columns: List[str] = field(default_factory=list)
    rows: List[List[str]] = field(default_factory=list)


@dataclass
class WirePacket:
    """A parsed (or constructed) Microwire packet."""

    header: WireHeader
    fields: Dict[str, str] = field(default_factory=dict)
    human: Dict[str, int] = field(default_factory=dict)
    tables: List[WireTable] = field(default_factory=list)
    extras: Dict[str, str] = field(default_factory=dict)
    raw: str = ""
    warnings: List[str] = field(default_factory=list)


@dataclass
class ParseResult:
    """Result of parsing a message."""

    ok: bool
    packet: Optional[WirePacket] = None
    errors: List[str] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)
    used_fallback: bool = False


@dataclass
class AgentProfile:
    """Receiving model profile used by the adaptive politeness policy."""

    id: str = "unknown"
    tier: str = "unknown"  # strong | unknown | weak
    max_safe_tokens: int = 200
    supports_tables: bool = True


def format_issue(code: str, message: str, line: Optional[int] = None) -> str:
    """Format an error/warning string with a stable, parseable shape.

    The CLI turns ``CODE: message [line N]`` into ``file:line: CODE message``.
    """

    if line is not None:
        return "{0}: {1} [line {2}]".format(code, message, line)
    return "{0}: {1}".format(code, message)
