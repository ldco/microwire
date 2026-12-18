"""Contract types for the Microwire MW v1.2.1 protocol engine.

Canon: ``docs/SPEC.md`` (MW v1.2.1, single standard). The old multiline
v1.7-old format is not supported by this engine.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Dict, List, Optional

# Protocol canon (SPEC.md MW v1.3.0).
SPEC_VERSION = "1.3.0"
# Accepted ``spec_ver=`` values (1.2.1 packets stay valid).
SUPPORTED_SPEC_VERSIONS = ("1.2.1", "1.3.0")
WIRE_VERSION = 1

OPERATORS = ("TASK", "CTX", "ABORT", "OK", "ERR", "NEED", "ASK", "SYNC")
MODES = ("min", "std", "safe")
PRIORITIES = (1, 2, 3)

# Header direction ``d=``: agent-agent, answer to human, and the legacy
# human-to-machine direction kept for the transpiler/harness compatibility.
DIR_MODES = ("m>m", "h>m", "m>h")

# Header keys after ``@H=1`` (SPEC §2), in canonical order.
HEADER_KEYS = ("f", "t", "id", "op", "p", "m", "d")

# Contract fields (SPEC §3).
CONTRACT_KEYS = (
    "spec_ver",
    "in",
    "goal",
    "out",
    "must",
    "no",
    "max",
    "sum",
    "ctx",
    "ctx_id",
    "ttl",
    "stop",
)

# Standard strictness flags (SPEC §3, v1.2.1).
STRICTNESS_KEYS = (
    "only_input_data",
    "on_invalid",
    "swap_from_to_on_err",
    "quote_escape",
    "immutable_deltas",
)

# Closed values for the strictness flags; any other value is E_SCHEMA.
STRICTNESS_VALUES = {
    "only_input_data": ("1",),
    "on_invalid": ("return_ERR_only",),
    "swap_from_to_on_err": ("1",),
    "quote_escape": ("backslash_and_double",),
    "immutable_deltas": ("1",),
}

# Additional fields kept by the engine modules (ERR wire fields, the h>m
# transpiler/humanizer compatibility fields, and the AgentProfile card).
COMPAT_KEYS = (
    "err",
    "msg",
    "ask",
    "ref",
    "quote",
    "read",
    "sig",
    "tone",
    "lang",
    "reply_ok",
    "reply_err",
    "rules",
    "agent",
    "tier",
    "tables",
    "human",
)

# Recognized field names (``tag_if(...)`` is matched by base name ``tag_if``).
KNOWN_KEYS = CONTRACT_KEYS + STRICTNESS_KEYS + COMPAT_KEYS + ("tag_if",)

# Canonical serialization order (SPEC §3 order, then flags and compat fields).
CANONICAL_FIELD_ORDER = (
    "spec_ver",
    "in",
    "goal",
    "out",
    "reply_ok",
    "reply_err",
    "rules",
    "must",
    "no",
    "max",
    "sum",
    "ctx",
    "ctx_id",
    "ttl",
    "stop",
    "only_input_data",
    "on_invalid",
    "swap_from_to_on_err",
    "quote_escape",
    "immutable_deltas",
    # dynamic tag_if(...) fields are emitted here
    "err",
    "msg",
    "ask",
    "ref",
    "quote",
    "read",
    "sig",
    "tone",
    "lang",
    "agent",
    "tier",
    "tables",
    "human",
)

# ``tone=`` is a numeric equalizer scale over ``HUMAN_STATE_KEYS``
# (SPEC §3, v1.3.0): integer 0..100 per axis, same notation as ``human=``.
# ``lang=`` value: ISO 639-1, exactly two lowercase Latin letters.
LANG_RE = re.compile(r"^[a-z]{2}$")

# Error codes (SPEC §5).
E_PARSE = "E_PARSE"
E_SCHEMA = "E_SCHEMA"
E_MISSING = "E_MISSING"
E_BUDGET = "E_BUDGET"
E_STALE = "E_STALE"
ERROR_CODES = (E_PARSE, E_SCHEMA, E_MISSING, E_BUDGET, E_STALE)

# Kept for the thread ledger and legacy imports.
E_CLOSED = "E_CLOSED"
E_CTX = "E_CTX"

# Warning codes used by the engine.
W_UNKNOWN = "W_UNKNOWN"
W_INLINE = "W_INLINE"
W_REF = "W_REF"
W_WEAK_TABLES = "W_WEAK_TABLES"
W_TEXT = "W_TEXT"
W_FALLBACK = "W_FALLBACK"
W_SHIFT = "W_SHIFT"
W_MISSING = "W_MISSING"

# Terminal operators close a task branch (thread ledger).
TERMINAL_OPS = ("OK", "ERR", "ABORT")

# Human-only compatibility fields (the h>m transpiler line).
HUMAN_ONLY_KEYS = ("quote", "read", "sig")
HUMAN_STATE_KEYS = ("ang", "irr", "sat", "frz", "urg")

# Column type names allowed in ``@tbl`` headers.
COLUMN_TYPES = ("str", "num", "bool")


@dataclass
class WireHeader:
    """Packet header (SPEC §2).

    ``direction`` is retained only for the humanizer/harness display helpers;
    the wire format stores direction in the header ``d=`` field (``dir_mode``).
    """

    from_: str = ""
    to: str = ""
    direction: str = "->"
    task_id: str = ""
    op: str = ""
    priority: Optional[int] = 2
    mode: str = ""
    dir_mode: str = ""
    version: int = WIRE_VERSION


@dataclass
class WireTable:
    """A single-line ``@tbl`` table (SPEC §4).

    ``columns`` are column names, ``column_types`` is the parallel list of
    declared types (``str``, ``num``, ``bool``, ``enum(A|B|C)``) and ``rows``
    holds the final row values (deltas applied, immutable). ``deltas`` keeps
    the raw delta expressions that were applied, for introspection only.
    """

    name: Optional[str] = None
    columns: List[str] = field(default_factory=list)
    rows: List[List[str]] = field(default_factory=list)
    column_types: List[str] = field(default_factory=list)
    deltas: List[str] = field(default_factory=list)

    def type_for(self, index: int) -> str:
        if 0 <= index < len(self.column_types) and self.column_types[index]:
            return self.column_types[index]
        return "str"

    def row_for(self, row_id: str) -> Optional[List[str]]:
        for row in self.rows:
            if row and row[0] == row_id:
                return row
        return None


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
    """Result of parsing/validating a packet.

    ``packet`` is ``None`` whenever validation failed: half-parsed packets are
    forbidden, so a failed parse yields only an ``err_packet`` (``op=ERR``).
    """

    ok: bool
    packet: Optional[WirePacket] = None
    errors: List[str] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)
    used_fallback: bool = False
    err_packet: Optional[WirePacket] = None
    raw: str = ""


@dataclass
class AgentProfile:
    """Receiving model profile used by the adaptive politeness policy."""

    id: str = "unknown"
    tier: str = "unknown"  # strong | unknown | weak
    max_safe_tokens: int = 200
    supports_tables: bool = True


class WireError(ValueError):
    """Base error with a stable MW ``E_*`` code."""

    code = E_SCHEMA

    def __init__(self, message: str, code: Optional[str] = None) -> None:
        super().__init__(message)
        self.message = message
        if code is not None:
            self.code = code


class ParseError(WireError):
    """Syntax / wire-format violation (``E_PARSE``)."""

    code = E_PARSE


class SchemaError(WireError):
    """Schema / table / delta violation (``E_SCHEMA``)."""

    code = E_SCHEMA


class StaleError(WireError):
    """Stale or desynchronized context (``E_STALE``)."""

    code = E_STALE


def format_issue(code: str, message: str, line: Optional[int] = None) -> str:
    """Format an error/warning string with a stable, parseable shape.

    The CLI turns ``CODE: message [line N]`` into ``file:line: CODE message``.
    Single-line v1.2.1 packets always report line 1.
    """

    if line is not None:
        return "{0}: {1} [line {2}]".format(code, message, line)
    return "{0}: {1}".format(code, message)
