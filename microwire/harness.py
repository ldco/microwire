"""Hermes harness adapter: chat test prefixes -> Microwire packets.

The Hermes harness treats a chat message as a Microwire ``h>m`` test message
when it starts with one of the markers in :data:`TEST_PREFIXES` (``#мв`` for
Russian chat, ``#mw`` for English/ASCII; leading whitespace allowed, matching
is case-insensitive). The prefix is stripped and the rest is transpiled into a
validated ``h>m`` packet.

Everything here works offline: :func:`incoming` uses the deterministic
code-only transpiler by default and never touches the network unless the caller
supplies its own ``meaning_fn`` hook.
"""

from __future__ import annotations

from typing import Any, Callable, List, Optional

from .humanize import humanize
from .transpile import transpile
from .types import WireHeader, WirePacket

# Test-message prefixes accepted by the chat harness.
TEST_PREFIXES = ("#мв", "#mw")


def _matched_prefix(text: object) -> str:
    """Return the matched prefix as it appears in ``text`` ("" if none)."""

    if not isinstance(text, str):
        return ""
    stripped = text.lstrip()
    lowered = stripped.lower()
    for prefix in TEST_PREFIXES:
        if not lowered.startswith(prefix):
            continue
        rest = stripped[len(prefix) :]
        if rest == "" or rest[:1].isspace():
            return stripped[: len(prefix)]
    return ""


def is_test_message(text: object) -> bool:
    """True iff the stripped text starts with a ``#мв``/``#mw`` prefix."""

    return bool(_matched_prefix(text))


def strip_prefix(text: object) -> str:
    """Remove the matched test prefix and surrounding whitespace.

    When no prefix is present the text is returned stripped of whitespace.
    """

    if not isinstance(text, str):
        return ""
    stripped = text.strip()
    prefix = _matched_prefix(stripped)
    if prefix:
        return stripped[len(prefix) :].strip()
    return stripped


def incoming(
    text: object,
    src: str = "u",
    dst: str = "hermes",
    meaning_fn: Optional[Callable[[str], Any]] = None,
    *,
    task_id: str = "t1",
    op: str = "TASK",
    priority: int = 2,
    mode: str = "std",
) -> Optional[WirePacket]:
    """Transpile a prefixed chat message into an ``h>m`` packet.

    Returns ``None`` when ``text`` is not a test message (no ``#мв``/``#mw``
    prefix). Otherwise the prefix is stripped and the body is transpiled with
    :func:`microwire.transpile.transpile` as an ``h>m`` packet from ``src`` to
    ``dst``. By default the offline deterministic path is used (no model, no
    network); when ``meaning_fn`` is supplied it is used for the meaning and
    the packet is still validated and sanitized by the transpiler.
    """

    if not is_test_message(text):
        return None
    body = strip_prefix(text)
    if meaning_fn is not None:
        result = transpile(
            body,
            sender=src,
            receiver=dst,
            task_id=task_id,
            op=op,
            priority=priority,
            mode=mode,
            use_model=True,
            meaning_fn=meaning_fn,
        )
    else:
        result = transpile(
            body,
            sender=src,
            receiver=dst,
            task_id=task_id,
            op=op,
            priority=priority,
            mode=mode,
            use_model=False,
        )
    return result.packet


def _header_brief(header: WireHeader) -> str:
    """One-line protocol summary for the agent prompt."""

    parts: List[str] = ["Microwire"]
    if header.op:
        parts.append(header.op)
    if header.task_id:
        parts.append("#" + header.task_id)
    if header.from_ or header.to:
        parts.append(
            "{0}{1}{2}".format(
                header.from_, header.direction or "->", header.to
            )
        )
    if header.priority is not None:
        parts.append("^{0}".format(header.priority))
    if header.mode:
        parts.append("~" + header.mode.lstrip("~"))
    if header.dir_mode:
        parts.append(header.dir_mode)
    return " ".join(parts)


def packet_to_agent_prompt(packet: WirePacket) -> str:
    """Compact agent instruction built from the header and :func:`humanize`.

    The prompt always names the ``goal`` field explicitly for the receiving
    agent, includes the other meaning fields (``out``, ``must``, ``no``) when
    present, and adds the humanized line (read/tone hint for ``h>m``).
    """

    header_line = _header_brief(packet.header)
    goal = " ".join(str(packet.fields.get("goal", "")).split())
    humanized = humanize(packet)

    lines: List[str] = [header_line]
    if goal:
        lines.append("goal: " + goal)
    for key in ("out", "must", "no"):
        value = " ".join(str(packet.fields.get(key, "")).split())
        if value:
            lines.append("{0}: {1}".format(key, value))
    tone = " ".join(str(packet.fields.get("tone", "")).split())
    if tone:
        lines.append("tone: {0} — match this tone in the answer".format(tone))
    lang = " ".join(str(packet.fields.get("lang", "")).split())
    if lang:
        lines.append("answer language: {0}".format(lang))
    if humanized and humanized not in (goal, header_line):
        lines.append("humanized: " + humanized)
    lines.append("Act on the goal; if a tone hint is present, match it.")
    return "\n".join(lines)
