"""Serializer for Microwire MW v1.2.1 single-line packets (docs/SPEC.md).

A packet is rendered as exactly one physical line::

    @H=1|f=..|t=..|id=..|op=..|p=..|m=..|d=..|field=..|...|@tbl=..

Values are quoted with ``"..."`` (escaping ``\\`` and ``"`` with a backslash)
whenever they contain whitespace or a structural delimiter, so the output is
always re-parseable by :func:`microwire.parser.parse`.
"""

from __future__ import annotations

from dataclasses import replace
from typing import Dict, List, Optional, Tuple

from .types import (
    CANONICAL_FIELD_ORDER,
    DIR_MODES,
    HUMAN_STATE_KEYS,
    MODES,
    OPERATORS,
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
    """Render a packet as one canonical MW v1.2.1 line (terminated by ``\\n``).

    ``include_version`` is accepted for backward compatibility with callers
    that used to omit the old header version; the v1.2.1 header always starts
    with ``@H=1``. When ``profile.supports_tables`` is false tables are
    expanded into the ``sum`` field as before.
    """

    if profile is not None and not profile.supports_tables and packet.tables:
        packet = expand_tables(packet)

    segments: List[str] = [_serialize_header(packet.header)]

    fields: Dict[str, str] = dict(packet.fields)
    human_from_fields = fields.pop("human", None)

    emitted: set = set()
    tag_if_keys = [key for key in fields if key.startswith("tag_if(") and key.endswith(")")]

    def emit_field(key: str, value: object) -> None:
        if value is None:
            return
        text = str(value)
        if text == "":
            return
        segments.append(key + "=" + _encode_value(text))
        emitted.add(key)

    for key in CANONICAL_FIELD_ORDER:
        if key == "err" and tag_if_keys:
            for tag_key in tag_if_keys:
                emit_field(tag_key, fields.get(tag_key))
        if key in fields:
            emit_field(key, fields.get(key))

    for key, value in fields.items():
        if key in emitted:
            continue
        emit_field(key, value)
    for key, value in packet.extras.items():
        if key in emitted:
            continue
        emit_field(key, value)

    # Human state compatibility field (h>m transpiler telemetry).
    if packet.human:
        ordered = [k for k in HUMAN_STATE_KEYS if k in packet.human]
        ordered += [k for k in packet.human if k not in HUMAN_STATE_KEYS]
        human_value = ",".join("{0}:{1}".format(k, packet.human[k]) for k in ordered)
        if human_value:
            emit_field("human", human_value)
    elif human_from_fields:
        emit_field("human", human_from_fields)

    for table in packet.tables:
        segments.append(_serialize_table(table))

    return "|".join(segments) + "\n"


def _serialize_header(header: WireHeader) -> str:
    from_ = header.from_ or "unknown"
    to = header.to or "unknown"
    task_id = header.task_id or "0"
    op = header.op if header.op in OPERATORS else "OK"
    priority = header.priority if header.priority in (1, 2, 3) else 2
    mode = header.mode if header.mode in MODES else "std"
    dir_mode = header.dir_mode if header.dir_mode in DIR_MODES else "m>m"
    return (
        "@H=1"
        "|f={0}|t={1}|id={2}|op={3}|p={4}|m={5}|d={6}".format(
            from_, to, task_id, op, priority, mode, dir_mode
        )
    )


def _encode_value(value: str) -> str:
    text = str(value)
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\\n")
    if _needs_quote(text):
        escaped = text.replace("\\", "\\\\").replace('"', '\\"')
        return '"' + escaped + '"'
    return text


def _needs_quote(text: str) -> bool:
    if text == "":
        return False
    if any(ch.isspace() for ch in text):
        return True
    if any(ch in text for ch in ('"', "\\", "|", ",")):
        return True
    if "//" in text:
        return True
    return False


def _encode_cell(value: object, *, first: bool = False) -> str:
    text = str(value)
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\\n")
    if text == "":
        return '""'
    needs_quote = (
        any(ch.isspace() for ch in text)
        or any(ch in text for ch in (",", "|", '"', "\\"))
        or "//" in text
        or (first and text[:1] in ("+", "~", "-"))
    )
    if needs_quote:
        escaped = text.replace("\\", "\\\\").replace('"', '\\"')
        return '"' + escaped + '"'
    return text


def escape_cell(value: str, first: bool = False) -> str:
    """Escape one table cell for the single-line ``@tbl`` form.

    Cells with commas, ``//``, ``|``, quotes, backslashes or whitespace are
    wrapped in ``"..."`` (internal ``\\`` and ``"`` are backslash-escaped).
    The first cell of a row is quoted when it could be mistaken for a delta
    prefix (``+``, ``~``, ``-``).
    """

    return _encode_cell(value, first=first)


def _serialize_table(table: WireTable) -> str:
    name = table.name or "tbl"
    col_defs: List[str] = []
    for idx, column in enumerate(table.columns):
        col_type = table.type_for(idx)
        if col_type and col_type != "str":
            col_defs.append("{0}:{1}".format(column, col_type))
        else:
            col_defs.append(column)
    head = "@tbl={0}({1})".format(name, ",".join(col_defs))
    row_strings: List[str] = []
    for row in table.rows:
        cells = [
            _encode_cell(cell, first=(idx == 0)) for idx, cell in enumerate(row)
        ]
        row_strings.append(",".join(cells))
    if row_strings:
        return head + "//" + "//".join(row_strings)
    return head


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
