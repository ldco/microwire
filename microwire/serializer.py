"""Serializer for Microwire packets (SPEC.md v1, TZ §3.3)."""

from __future__ import annotations

from dataclasses import replace
from typing import Dict, List, Optional, Tuple

from .types import (
    HUMAN_STATE_KEYS,
    KNOWN_KEYS,
    AgentProfile,
    WireHeader,
    WirePacket,
    WireTable,
)


def serialize(
    packet: WirePacket,
    profile: Optional[AgentProfile] = None,
    include_version: bool = True,
) -> str:
    """Render a packet as canonical Microwire text.

    When ``profile`` does not support tables (``supports_tables=False``), tables
    are expanded into a bulleted list appended to the ``sum`` field; each item
    is prefixed with ``tbl:`` (or ``tbl:<name>``) and has the form
    ``- tbl:<name> | col1: a; col2: b``.
    """

    if profile is not None and not profile.supports_tables and packet.tables:
        packet = expand_tables(packet)

    lines: List[str] = [_serialize_header(packet.header, include_version)]

    if packet.human:
        ordered = [k for k in HUMAN_STATE_KEYS if k in packet.human]
        ordered += [k for k in packet.human if k not in HUMAN_STATE_KEYS]
        lines.append(
            "!u[" + ",".join("{0}:{1}".format(k, packet.human[k]) for k in ordered) + "]"
        )

    seen: set = set()
    for key in KNOWN_KEYS:
        seen.add(key)
        value = packet.fields.get(key)
        if value is None or value == "":
            continue
        lines.extend(_serialize_field(key, value))
    for key, value in packet.fields.items():
        if key in seen:
            continue
        seen.add(key)
        if value is None or value == "":
            continue
        lines.extend(_serialize_field(key, value))
    for key, value in packet.extras.items():
        if key in seen:
            continue
        seen.add(key)
        if value is None or value == "":
            continue
        lines.extend(_serialize_field(key, value))

    for table in packet.tables:
        lines.append(_serialize_table_header(table))
        for row in table.rows:
            lines.append(",".join(escape_cell(cell) for cell in row))

    return "\n".join(lines) + "\n"


def _serialize_header(header: WireHeader, include_version: bool = True) -> str:
    parts: List[str] = ["@H"]
    if include_version and header.version == 1:
        parts.append("v1")
    direction = header.direction if header.direction in ("->", "<>") else "->"
    if header.from_ or header.to:
        parts.append("{0}{1}{2}".format(header.from_, direction, header.to))
    if header.task_id:
        task_id = header.task_id
        parts.append(task_id if task_id.startswith("#") else "#" + task_id)
    if header.op:
        parts.append(header.op)
    if header.priority is not None:
        parts.append("^{0}".format(header.priority))
    if header.mode:
        parts.append("~" + header.mode.lstrip("~"))
    if header.dir_mode:
        parts.append(header.dir_mode)
    return " ".join(parts)


def _serialize_field(key: str, value: str) -> List[str]:
    parts = str(value).split("\n")
    first = parts[0]
    out = ["{0}: {1}".format(key, first) if first else "{0}:".format(key)]
    out.extend(parts[1:])
    return out


def escape_cell(value: str) -> str:
    """Escape one table cell: backslash, comma and newline (SPEC §6).

    Cells that begin with a double quote or have leading/trailing whitespace
    are wrapped in CSV double quotes (internal quotes doubled), so the cell
    survives a serialize -> parse round-trip unambiguously.
    """

    text = str(value)
    escaped = (
        text.replace("\\", "\\\\")
        .replace(",", "\\,")
        .replace("\n", "\\n")
    )
    if text.startswith('"') or text != text.strip():
        escaped = '"' + escaped.replace('"', '""') + '"'
    return escaped


def _serialize_table_header(table: WireTable) -> str:
    cols = ",".join(table.columns)
    if table.name:
        return "@tbl[{0}:{1}]".format(table.name, cols)
    return "@tbl[{0}]".format(cols)


def table_as_list_lines(table: WireTable) -> List[str]:
    """Render all rows of a table as bulleted ``- tbl...`` lines."""

    prefix = "tbl:" + table.name if table.name else "tbl"
    out: List[str] = []
    for row in table.rows:
        pairs = []
        for idx, column in enumerate(table.columns):
            cell = row[idx] if idx < len(row) else ""
            pairs.append("{0}: {1}".format(column, cell))
        out.append("- {0} | {1}".format(prefix, "; ".join(pairs)))
    return out


def expand_tables(packet: WirePacket) -> WirePacket:
    """Return a copy where ``@tbl`` blocks are expanded into the ``sum`` field."""

    if not packet.tables:
        return packet

    extra_lines: List[str] = []
    for table in packet.tables:
        extra_lines.extend(table_as_list_lines(table))

    fields: Dict[str, str] = dict(packet.fields)
    if extra_lines:
        joined = "\n".join(extra_lines)
        existing = fields.get("sum", "")
        fields["sum"] = (existing + "\n" + joined) if existing else joined

    return replace(
        packet,
        fields=fields,
        tables=[],
        warnings=list(packet.warnings),
    )


def tuple_header(header: WireHeader) -> Tuple[str, ...]:
    """Stable identity tuple for header comparison (helper for callers/tests)."""

    return (
        str(header.version),
        header.from_,
        header.to,
        header.direction,
        header.task_id,
        header.op,
        "" if header.priority is None else str(header.priority),
        header.mode,
        header.dir_mode,
    )
