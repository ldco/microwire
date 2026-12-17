"""Adaptive politeness policy (SPEC §4, TZ §3.4)."""

from __future__ import annotations

from dataclasses import replace
from typing import Dict

from .serializer import expand_tables
from .types import AgentProfile, W_WEAK_TABLES, WirePacket, format_issue

DEFAULT_OUT = "short summary + refs"
DEFAULT_MAX = "120 tok"
DEFAULT_MUST = "follow out contract; ask if unclear"
DEFAULT_NO = "no scope expansion; no raw data dumps"

_TIER_MODES = {
    "strong": "min",
    "unknown": "std",
    "weak": "safe",
}


def choose_mode(profile: AgentProfile) -> str:
    """Pick ``min`` / ``std`` / ``safe`` for the receiving model profile."""

    tier = getattr(profile, "tier", "unknown")
    return _TIER_MODES.get(tier, "std")


def apply_policy(packet: WirePacket, profile: AgentProfile) -> WirePacket:
    """Apply the adaptive politeness policy to a packet.

    An explicitly set ``packet.header.mode`` is never overwritten. Unknown
    (external) profiles get explicit ``out:`` and ``max:``; weak profiles get
    ``must:``/``no:`` and their tables are expanded into a list (with
    ``W_WEAK_TABLES``).
    """

    tier = getattr(profile, "tier", "unknown")
    header = replace(packet.header)
    fields: Dict[str, str] = dict(packet.fields)
    warnings = list(packet.warnings)

    if not header.mode:
        header.mode = choose_mode(profile)

    if tier == "unknown":
        if not fields.get("out", "").strip():
            fields["out"] = DEFAULT_OUT
        if not fields.get("max", "").strip():
            fields["max"] = DEFAULT_MAX
    elif tier == "weak":
        if not fields.get("must", "").strip():
            fields["must"] = DEFAULT_MUST
        if not fields.get("no", "").strip():
            fields["no"] = DEFAULT_NO

    tables = list(packet.tables)
    if tables and tier == "weak":
        warnings.append(
            format_issue(
                W_WEAK_TABLES,
                "weak model profile: tables are expanded into a list",
            )
        )

    result = WirePacket(
        header=header,
        fields=fields,
        tables=tables,
        extras=dict(packet.extras),
        raw=packet.raw,
        warnings=warnings,
    )

    expand = bool(tables) and (tier == "weak" or not profile.supports_tables)
    if expand:
        result = expand_tables(result)
        result.warnings = warnings

    return result
