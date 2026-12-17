"""AgentProfile passport card (SPEC.md §11).

The card is a ``SYNC`` packet that carries a receiving model's capability
profile so an orchestrator can query it instead of guessing.
"""

from __future__ import annotations

import re
from typing import Optional

from .types import AgentProfile, WireHeader, WirePacket

CARD_TASK_ID = "card"
_MAX_RE = re.compile(r"^\s*(\d+)\s*tok\s*$", re.IGNORECASE)


def profile_to_packet(
    profile: AgentProfile,
    sender: Optional[str] = None,
    to: str = "orch",
) -> WirePacket:
    """Render an :class:`AgentProfile` as a short ``SYNC`` card packet."""

    header = WireHeader(
        from_=sender or ("agent:" + profile.id),
        to=to,
        task_id=CARD_TASK_ID,
        op="SYNC",
        priority=3,
        mode="min",
    )
    fields = {
        "sum": "AgentProfile {0}".format(profile.id),
        "agent": profile.id,
        "tier": profile.tier,
        "max": "{0} tok".format(profile.max_safe_tokens),
        "tables": "yes" if profile.supports_tables else "no",
    }
    return WirePacket(header=header, fields=fields)


def profile_from_packet(packet: WirePacket) -> AgentProfile:
    """Read back an :class:`AgentProfile` from a card packet."""

    fields = packet.fields
    defaults = AgentProfile()
    agent = (fields.get("agent") or "").strip()
    tier = (fields.get("tier") or "").strip() or defaults.tier
    max_match = _MAX_RE.match((fields.get("max") or "").strip())
    max_safe_tokens = (
        int(max_match.group(1)) if max_match else defaults.max_safe_tokens
    )
    tables_raw = fields.get("tables")
    if tables_raw is None:
        supports_tables = defaults.supports_tables
    else:
        supports_tables = tables_raw.strip().lower() == "yes"
    return AgentProfile(
        id=agent or defaults.id,
        tier=tier,
        max_safe_tokens=max_safe_tokens,
        supports_tables=supports_tables,
    )
