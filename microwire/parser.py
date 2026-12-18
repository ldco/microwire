"""Parser and validator for Microwire MW v1.2.1 single-line packets.

Canon: ``docs/SPEC.md``. The parser enforces one physical line per packet,
no whitespace outside quotes, quote-aware delimiters, typed ``@tbl`` tables
with immutable deltas (``+``/``~``/``-``), and the ``E_PARSE`` / ``E_SCHEMA`` /
``E_MISSING`` / ``E_BUDGET`` / ``E_STALE`` error contract.

Design notes (deviations/interpretations documented for the roadmap report):

* ``|`` splits top-level fields only when it is outside quotes and the text
  after it starts a recognized field key (or ``@tbl=``). This is what lets the
  canonical §7 exemplar carry the unquoted ``err_codes=E_PARSE|E_SCHEMA|
  E_MISSING`` inside ``must=...`` without splitting the packet.
* ``E_MISSING`` for ``in=``: ``in=`` is mandatory when the packet declares the
  top-level strictness flag ``only_input_data=1`` (the anti-hallucination mode
  forbids outside context, so an input reference is required). ``goal=`` is
  mandatory for ``op=TASK``.
* ``E_BUDGET``: ``max=<N>[t|tok]`` is compared with the packet's own token
  estimate ``ceil(len(line)/4)``; exceeding it returns ``E_BUDGET``.
* ``E_STALE``: flagged when ``ctx=`` and ``ctx_id=`` disagree, when ``ttl=0``
  (zero lifetime), or when a ``SYNC`` packet sends table deltas without a
  declared schema/base table (desynchronized context; unless ``base_tables``
  is supplied to :func:`parse`).
"""

from __future__ import annotations

import re
from typing import Dict, List, Mapping, Optional, Sequence, Tuple, Union

from .refs import RefError, Refs, iter_refs
from .types import (
    CANONICAL_FIELD_ORDER,
    DIR_MODES,
    E_BUDGET,
    E_MISSING,
    E_PARSE,
    E_SCHEMA,
    E_STALE,
    ERROR_CODES,
    HEADER_KEYS,
    HUMAN_ONLY_KEYS,
    HUMAN_STATE_KEYS,
    KNOWN_KEYS,
    LANG_RE,
    MODES,
    OPERATORS,
    SPEC_VERSION,
    STRICTNESS_VALUES,
    SUPPORTED_SPEC_VERSIONS,
    W_INLINE,
    W_REF,
    W_UNKNOWN,
    ParseError,
    ParseResult,
    SchemaError,
    StaleError,
    WireError,
    WireHeader,
    WirePacket,
    WireTable,
    format_issue,
)

# Endpoint / identifier grammars.
_ENDPOINT_RE = re.compile(r"^[A-Za-z0-9_:.+\-]+$")
_TASK_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]+$")
_FIELD_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]*(?:\([^()]*\))?$")
_FIELD_START_RE = re.compile(
    r"(@tbl|[A-Za-z_][A-Za-z0-9_-]*(?:\([^()]*\))?)="
)
_CTX_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,31}$")
_TTL_RE = re.compile(r"^(\d+)([smh])$")
_MAX_RE = re.compile(r"^\s*(\d+)\s*(?:t|tok|tokens?)?\s*$", re.IGNORECASE)
_NUM_RE = re.compile(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$")
_TABLE_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]*$")
_COL_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]*$")
_ENUM_VALUE_RE = re.compile(r"^[A-Za-z0-9_.\-]+$")
_DELTA_ROW_ID_RE = re.compile(r"^[^\s,|~/]+$")
_ISSUE_CODE_RE = re.compile(r"^([A-Z][A-Z0-9_]*):\s*(.*)$", re.DOTALL)

INLINE_WARN_CHARS = 240
ERR_MSG_LIMIT = 200

# Recognized field names for top-level ``|`` splitting (header + body).
_SPLIT_KEYS = frozenset(KNOWN_KEYS) | frozenset(HEADER_KEYS)


# ---------------------------------------------------------------------------
# Quote-aware lexical helpers
# ---------------------------------------------------------------------------


def _parse_quoted_value(raw: str) -> str:
    """Decode a fully quoted value (``"..."``) with ``\\"`` / ``""`` escapes."""

    if not raw.startswith('"'):
        raise ParseError("expected opening quote")
    out: List[str] = []
    i = 1
    n = len(raw)
    while i < n:
        ch = raw[i]
        if ch == "\\":
            if i + 1 < n and raw[i + 1] in ('"', "\\"):
                out.append(raw[i + 1])
                i += 2
                continue
            out.append("\\")
            i += 1
            continue
        if ch == '"':
            if i + 1 < n and raw[i + 1] == '"':
                out.append('"')
                i += 2
                continue
            if i + 1 != n:
                raise ParseError("unexpected characters after closing quote")
            return "".join(out)
        out.append(ch)
        i += 1
    raise ParseError("unclosed quote")


def _decode_cell(raw: str) -> str:
    """Decode one table cell / delta value token."""

    if raw.startswith('"'):
        return _parse_quoted_value(raw)
    if '"' in raw:
        raise ParseError("quote inside unquoted cell")
    if "|" in raw:
        raise ParseError("unquoted '|' in table cell")
    return raw


def _decode_delta_value(raw: str) -> str:
    if raw.startswith('"'):
        return _parse_quoted_value(raw)
    if '"' in raw:
        raise ParseError("quote inside unquoted delta value")
    if "|" in raw:
        raise ParseError("unquoted '|' in delta value")
    return raw


def _looks_like_field_start(line: str, pos: int) -> bool:
    match = _FIELD_START_RE.match(line, pos)
    if not match:
        return False
    token = match.group(1)
    if token == "@tbl":
        return True
    base = token.split("(", 1)[0]
    return base in _SPLIT_KEYS


def _scan_and_split_fields(line: str) -> List[str]:
    """Validate quotes/whitespace and split the line at top-level ``|``.

    A ``|`` splits only outside quotes and when the remainder begins with a
    recognized ``key=`` (or ``@tbl=``). Unquoted ``|`` inside a value such as
    §7 ``err_codes=E_PARSE|E_SCHEMA|E_MISSING`` is preserved.
    """

    segments: List[str] = []
    start = 0
    in_quote = False
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if in_quote:
            if ch == "\\":
                if i + 1 < n and line[i + 1] in ('"', "\\"):
                    i += 2
                    continue
                i += 1
                continue
            if ch == '"':
                if i + 1 < n and line[i + 1] == '"':
                    i += 2
                    continue
                in_quote = False
                i += 1
                continue
            i += 1
            continue
        if ch == '"':
            in_quote = True
            i += 1
            continue
        if ch.isspace():
            raise ParseError(
                "whitespace outside quotes is forbidden (offset {0})".format(i)
            )
        if ch == "|" and _looks_like_field_start(line, i + 1):
            segments.append(line[start:i])
            start = i + 1
        i += 1
    if in_quote:
        raise ParseError("unclosed quote")
    segments.append(line[start:])
    return segments


def _split_quote_aware(text: str, delimiter: str) -> List[str]:
    """Split ``text`` on a literal delimiter outside ``"..."`` quotes."""

    parts: List[str] = []
    start = 0
    in_quote = False
    i = 0
    n = len(text)
    dlen = len(delimiter)
    while i < n:
        ch = text[i]
        if in_quote:
            if ch == "\\":
                if i + 1 < n and text[i + 1] in ('"', "\\"):
                    i += 2
                    continue
                i += 1
                continue
            if ch == '"':
                if i + 1 < n and text[i + 1] == '"':
                    i += 2
                    continue
                in_quote = False
                i += 1
                continue
            i += 1
            continue
        if ch == '"':
            in_quote = True
            i += 1
            continue
        if text.startswith(delimiter, i):
            parts.append(text[start:i])
            i += dlen
            start = i
            continue
        i += 1
    if in_quote:
        raise ParseError("unclosed quote")
    parts.append(text[start:])
    return parts


# ---------------------------------------------------------------------------
# Header (SPEC §2)
# ---------------------------------------------------------------------------


def _parse_header(segments: Sequence[str]) -> WireHeader:
    if not segments:
        raise ParseError("empty packet")
    first = segments[0]
    if not first.startswith("@H="):
        raise ParseError("broken header: packet must start with @H=1")
    if first != "@H=1":
        raise ParseError(
            "broken header: unsupported protocol version {0!r}".format(first[3:])
        )
    required = 1 + len(HEADER_KEYS)
    if len(segments) < required:
        raise ParseError(
            "broken header: expected @H=1 plus {0} fields, got {1}".format(
                len(HEADER_KEYS), max(0, len(segments) - 1)
            )
        )
    values: Dict[str, str] = {}
    for idx, key in enumerate(HEADER_KEYS, start=1):
        segment = segments[idx]
        prefix = key + "="
        if not segment.startswith(prefix):
            raise ParseError(
                "broken header: expected {0}=..., got {1!r}".format(
                    key, segment[:24]
                )
            )
        value = segment[len(prefix) :]
        if not value:
            raise ParseError("broken header: empty {0}=".format(key))
        if '"' in value:
            raise ParseError("broken header: quotes are not allowed in {0}=".format(key))
        values[key] = value

    header = WireHeader(version=1)

    if not _ENDPOINT_RE.match(values["f"]):
        raise ParseError("broken header: bad sender f={0}".format(values["f"]))
    if not _ENDPOINT_RE.match(values["t"]):
        raise ParseError("broken header: bad receiver t={0}".format(values["t"]))
    if not _TASK_ID_RE.match(values["id"]):
        raise ParseError("broken header: bad id={0}".format(values["id"]))
    if values["op"] not in OPERATORS:
        raise ParseError("broken header: unknown op={0}".format(values["op"]))
    if values["p"] not in ("1", "2", "3"):
        raise ParseError("broken header: bad priority p={0}".format(values["p"]))
    if values["m"] not in MODES:
        raise ParseError("broken header: bad mode m={0}".format(values["m"]))
    if values["d"] not in DIR_MODES:
        raise ParseError("broken header: bad direction d={0}".format(values["d"]))

    header.from_ = values["f"]
    header.to = values["t"]
    header.task_id = values["id"]
    header.op = values["op"]
    header.priority = int(values["p"])
    header.mode = values["m"]
    header.dir_mode = values["d"]
    header.direction = "->"
    return header


# ---------------------------------------------------------------------------
# Tables and immutable deltas (SPEC §4)
# ---------------------------------------------------------------------------


def _normalize_column_type(type_spec: str) -> str:
    if type_spec in ("str", "num", "bool"):
        return type_spec
    match = re.fullmatch(r"enum\(([^()]*)\)", type_spec)
    if match:
        inner = match.group(1)
        values = inner.split("|") if inner else []
        if not values or any(not _ENUM_VALUE_RE.match(v) for v in values):
            raise SchemaError("bad enum column type: {0}".format(type_spec))
        if len(set(values)) != len(values):
            raise SchemaError("duplicate enum value in {0}".format(type_spec))
        return type_spec
    raise SchemaError("unknown column type: {0}".format(type_spec or "(empty)"))


def _split_schema_columns(inner: str) -> List[str]:
    """Split column definitions on top-level commas (paren-aware)."""

    parts: List[str] = []
    start = 0
    depth = 0
    for i, ch in enumerate(inner):
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth < 0:
                raise ParseError("unbalanced parentheses in @tbl schema")
        elif ch == "," and depth == 0:
            parts.append(inner[start:i])
            start = i + 1
    if depth != 0:
        raise ParseError("unbalanced parentheses in @tbl schema")
    parts.append(inner[start:])
    return parts


def _parse_column_defs(inner: str) -> Tuple[List[str], List[str]]:
    if not inner:
        raise SchemaError("table has no columns")
    columns: List[str] = []
    types: List[str] = []
    for raw_def in _split_schema_columns(inner):
        if not raw_def:
            raise SchemaError("empty column definition in @tbl header")
        if ":" in raw_def:
            name, _, type_part = raw_def.partition(":")
            if not type_part:
                raise SchemaError("empty column type for {0}".format(name))
            col_type = _normalize_column_type(type_part)
        else:
            name = raw_def
            col_type = "str"
        if not _COL_NAME_RE.match(name):
            raise SchemaError("bad column name: {0}".format(name))
        if name in columns:
            raise SchemaError("duplicate column name: {0}".format(name))
        columns.append(name)
        types.append(col_type)
    return columns, types


def _validate_typed_value(column_type: str, value: str, column: str) -> None:
    if column_type == "str":
        return
    if column_type == "num":
        if not _NUM_RE.match(value):
            raise SchemaError(
                "column {0}: expected num, got {1!r}".format(column, value[:32])
            )
        return
    if column_type == "bool":
        if value not in ("true", "false"):
            raise SchemaError(
                "column {0}: expected bool (true|false), got {1!r}".format(
                    column, value[:32]
                )
            )
        return
    if column_type.startswith("enum(") and column_type.endswith(")"):
        allowed = column_type[len("enum(") : -1].split("|")
        if value not in allowed:
            raise SchemaError(
                "column {0}: expected enum({1}), got {2!r}".format(
                    column, "|".join(allowed), value[:32]
                )
            )
        return
    raise SchemaError("unknown column type: {0}".format(column_type))


def _split_cells(row: str) -> List[str]:
    raw_cells = _split_quote_aware(row, ",")
    return [_decode_cell(cell) for cell in raw_cells]


def _split_row_segments(rows_part: str) -> List[str]:
    return _split_quote_aware(rows_part, "//")


def _find_top_level_delim(text: str, delimiter: str) -> int:
    """Index of the first delimiter outside quotes, or -1."""

    in_quote = False
    i = 0
    n = len(text)
    dlen = len(delimiter)
    while i < n:
        ch = text[i]
        if in_quote:
            if ch == "\\":
                if i + 1 < n and text[i + 1] in ('"', "\\"):
                    i += 2
                    continue
                i += 1
                continue
            if ch == '"':
                if i + 1 < n and text[i + 1] == '"':
                    i += 2
                    continue
                in_quote = False
                i += 1
                continue
            i += 1
            continue
        if ch == '"':
            in_quote = True
            i += 1
            continue
        if text.startswith(delimiter, i):
            return i
        i += 1
    if in_quote:
        raise ParseError("unclosed quote")
    return -1


def _copy_types(table: WireTable) -> List[str]:
    if table.column_types:
        types = list(table.column_types)
        if len(types) < len(table.columns):
            types.extend(["str"] * (len(table.columns) - len(types)))
        return types[: len(table.columns)]
    return ["str"] * len(table.columns)


def apply_deltas(table: WireTable, delta_rows: Sequence[str]) -> WireTable:
    """Apply ``+``/``~``/``-`` delta rows to ``table`` immutably.

    Returns a new :class:`WireTable`; the input table (and its row lists) are
    never mutated (SPEC §4.2, ``immutable_deltas=1``). Raises
    :class:`SchemaError` (``E_SCHEMA``) for unknown row/column, column-count
    mismatch or a type mismatch, and :class:`ParseError` (``E_PARSE``) for a
    malformed delta expression.
    """

    columns = list(table.columns)
    types = _copy_types(table)
    rows = [list(row) for row in table.rows]
    deltas = list(table.deltas)

    for raw_delta in delta_rows:
        if not isinstance(raw_delta, str) or not raw_delta:
            raise ParseError("empty delta row")
        deltas.append(raw_delta)
        op = raw_delta[0]
        if op == "+":
            cells = _split_cells(raw_delta[1:])
            if len(cells) != len(columns):
                raise SchemaError(
                    "delta +row has {0} cells, {1} columns declared".format(
                        len(cells), len(columns)
                    )
                )
            for idx, value in enumerate(cells):
                _validate_typed_value(types[idx], value, columns[idx])
            if cells:
                row_id = cells[0]
                if any(row and row[0] == row_id for row in rows):
                    raise SchemaError("duplicate row id: {0}".format(row_id))
            rows.append(cells)
            continue
        if op == "~":
            body = raw_delta[1:]
            eq = _find_top_level_delim(body, "=")
            if eq < 0:
                raise ParseError("malformed delta update: missing '='")
            left = body[:eq]
            raw_value = body[eq + 1 :]
            if "." not in left:
                raise ParseError("malformed delta update: expected ~ROW.col=value")
            row_id, col_name = left.rsplit(".", 1)
            if not row_id or not col_name:
                raise ParseError("malformed delta update: expected ~ROW.col=value")
            value = _decode_delta_value(raw_value)
            row_index = -1
            for idx, row in enumerate(rows):
                if row and row[0] == row_id:
                    row_index = idx
                    break
            if row_index < 0:
                raise SchemaError("unknown row in delta: {0}".format(row_id))
            if col_name not in columns:
                raise SchemaError("unknown column in delta: {0}".format(col_name))
            col_index = columns.index(col_name)
            _validate_typed_value(types[col_index], value, col_name)
            rows[row_index][col_index] = value
            continue
        if op == "-":
            row_id = raw_delta[1:]
            if not row_id or not _DELTA_ROW_ID_RE.match(row_id):
                raise ParseError("malformed delta delete: expected -ROW")
            row_index = -1
            for idx, row in enumerate(rows):
                if row and row[0] == row_id:
                    row_index = idx
                    break
            if row_index < 0:
                raise SchemaError("unknown row in delta: {0}".format(row_id))
            del rows[row_index]
            continue
        raise ParseError("malformed delta row: {0!r}".format(raw_delta[:32]))

    return WireTable(
        name=table.name,
        columns=columns,
        rows=rows,
        column_types=types,
        deltas=deltas,
    )


def _parse_table_value(
    value: str,
    *,
    op: str = "",
    base_tables: Optional[Mapping[str, WireTable]] = None,
) -> WireTable:
    sep = _find_top_level_delim(value, "//")
    if sep >= 0:
        head = value[:sep]
        rows_part = value[sep + 2 :]
        has_rows = True
    else:
        head = value
        rows_part = ""
        has_rows = False

    # Header: <name> or <name>(<col>[:type],...)
    if "(" in head:
        name_part, rest = head.split("(", 1)
        if not rest.endswith(")"):
            raise ParseError("malformed @tbl header: unclosed column list")
        inner = rest[:-1]
        has_schema = True
    else:
        name_part = head
        inner = ""
        has_schema = False
    if ")" in name_part or not _TABLE_NAME_RE.match(name_part):
        raise ParseError("malformed @tbl header: bad table name")
    name = name_part

    if has_schema:
        columns, types = _parse_column_defs(inner)
        rows: List[List[str]] = []
    else:
        base = (base_tables or {}).get(name)
        if base is None:
            if op == "SYNC" and has_rows:
                raise StaleError(
                    "SYNC delta references unknown table schema: {0}".format(name)
                )
            raise SchemaError("table has no column schema: {0}".format(name))
        columns = list(base.columns)
        types = _copy_types(base)
        rows = [list(row) for row in base.rows]

    deltas: List[str] = []
    if has_rows:
        raw_rows = _split_row_segments(rows_part)
        for raw_row in raw_rows:
            if raw_row == "":
                raise SchemaError("empty row in table {0}".format(name))
            if raw_row[0] in "+~-":
                updated = apply_deltas(
                    WireTable(
                        name=name,
                        columns=columns,
                        rows=rows,
                        column_types=types,
                        deltas=deltas,
                    ),
                    [raw_row],
                )
                rows = updated.rows
                deltas = updated.deltas
                continue
            if not columns:
                raise SchemaError("data row in table without schema: {0}".format(name))
            cells = _split_cells(raw_row)
            if len(cells) != len(columns):
                raise SchemaError(
                    "row has {0} cells, {1} columns declared".format(
                        len(cells), len(columns)
                    )
                )
            for idx, cell in enumerate(cells):
                _validate_typed_value(types[idx], cell, columns[idx])
            if cells and any(row and row[0] == cells[0] for row in rows):
                raise SchemaError("duplicate row id: {0}".format(cells[0]))
            rows.append(cells)

    return WireTable(
        name=name,
        columns=columns,
        rows=rows,
        column_types=types,
        deltas=deltas,
    )


# ---------------------------------------------------------------------------
# ERR packet helper (SPEC §5)
# ---------------------------------------------------------------------------


def _first_issue(errors: Sequence[str]) -> Tuple[str, str]:
    if errors:
        match = _ISSUE_CODE_RE.match(errors[0])
        if match:
            return match.group(1), match.group(2)
        return E_PARSE, errors[0]
    return E_PARSE, "invalid packet"


def _one_line_short(text: str, limit: int = ERR_MSG_LIMIT) -> str:
    collapsed = " ".join(str(text).split())
    if len(collapsed) > limit:
        return collapsed[: limit - 3].rstrip() + "..."
    return collapsed


def _salvage_header(raw: str) -> Dict[str, str]:
    if not raw:
        return {}
    line = raw.split("\n", 1)[0].split("\r", 1)[0]
    found: Dict[str, str] = {}
    for key in ("f", "t", "id", "op", "p", "m", "d"):
        match = re.search(r"(?:^|\|)" + key + r"=([^|]+)", line)
        if match:
            found[key] = match.group(1)
    return found


def make_err_packet(
    source: Union[str, ParseResult, WirePacket, None],
    *,
    code: Optional[str] = None,
    msg: Optional[str] = None,
) -> WirePacket:
    """Build the only valid answer to a failed packet: ``op=ERR``.

    ``f`` and ``t`` are swapped relative to the original packet, ``goal`` is
    excluded, ``m=min`` and ``err=<CODE>`` + one-line ``msg`` are emitted
    (SPEC §5). Accepts the failed raw text, a :class:`ParseResult` or a packet.
    """

    raw_text = ""
    orig_f = ""
    orig_t = ""
    orig_id = ""
    orig_p: Optional[int] = 2
    orig_d = "m>m"
    err_code = code
    err_msg = msg

    if isinstance(source, ParseResult):
        raw_text = source.raw
        if err_code is None or err_msg is None:
            first_code, first_msg = _first_issue(source.errors)
            err_code = err_code or first_code
            err_msg = err_msg or first_msg
        if source.err_packet is not None and code is None and msg is None:
            return source.err_packet
        salvaged = _salvage_header(raw_text)
        orig_f = salvaged.get("f", "")
        orig_t = salvaged.get("t", "")
        orig_id = salvaged.get("id", "")
        try:
            orig_p = int(salvaged.get("p", "2"))
        except ValueError:
            orig_p = 2
        orig_d = salvaged.get("d", "m>m")
    elif isinstance(source, WirePacket):
        header = source.header
        orig_f = header.from_
        orig_t = header.to
        orig_id = header.task_id
        orig_p = header.priority
        orig_d = header.dir_mode or "m>m"
        if err_code is None:
            err_code = source.fields.get("err") or E_PARSE
        if err_msg is None:
            err_msg = source.fields.get("msg") or "invalid packet"
    else:
        raw_text = "" if source is None else str(source)
        salvaged = _salvage_header(raw_text)
        orig_f = salvaged.get("f", "")
        orig_t = salvaged.get("t", "")
        orig_id = salvaged.get("id", "")
        try:
            orig_p = int(salvaged.get("p", "2"))
        except ValueError:
            orig_p = 2
        orig_d = salvaged.get("d", "m>m")
        if err_code is None:
            err_code = E_PARSE
        if err_msg is None:
            err_msg = "invalid packet"

    if err_code not in ERROR_CODES:
        # An ERR packet's err= value must be one of the canon codes.
        err_code = E_PARSE if not err_code else err_code
    if orig_p not in (1, 2, 3):
        orig_p = 2
    if orig_d not in DIR_MODES:
        orig_d = "m>m"

    header = WireHeader(
        from_=orig_t or "unknown",
        to=orig_f or "unknown",
        task_id=orig_id or "0",
        op="ERR",
        priority=orig_p,
        mode="min",
        dir_mode=orig_d,
        version=1,
    )
    fields = {"err": err_code, "msg": _one_line_short(err_msg or "")}
    return WirePacket(header=header, fields=fields, raw=raw_text)


def error_packet(
    source: Union[str, ParseResult, WirePacket, None],
    *,
    code: Optional[str] = None,
    msg: Optional[str] = None,
) -> WirePacket:
    """Alias for :func:`make_err_packet`."""

    return make_err_packet(source, code=code, msg=msg)


# ---------------------------------------------------------------------------
# Stale context check (E_STALE)
# ---------------------------------------------------------------------------


def check_stale(
    packet: WirePacket,
    *,
    base_tables: Optional[Mapping[str, WireTable]] = None,
) -> List[str]:
    """Return ``E_STALE`` issues for always-stale/desynchronized context.

    Detection rules (consistent with the single-packet protocol):

    * ``ctx=`` and ``ctx_id=`` are both present and unequal (desynced context);
    * ``ttl=`` is present with a zero lifetime (``ttl=0s``);
    * ``op=SYNC`` carries table deltas for a table with no schema/base table
      available (``base_tables`` may supply it; parse already fails such
      packets, this guards constructed packets).
    """

    issues: List[str] = []
    fields = packet.fields
    if (
        "ctx" in fields
        and "ctx_id" in fields
        and fields.get("ctx") != fields.get("ctx_id")
    ):
        issues.append(
            format_issue(
                E_STALE,
                "ctx={0} and ctx_id={1} disagree".format(
                    fields.get("ctx"), fields.get("ctx_id")
                ),
            )
        )
    if "ttl" in fields:
        match = _TTL_RE.match(fields.get("ttl", ""))
        if match and int(match.group(1)) == 0:
            issues.append(format_issue(E_STALE, "ttl=0: packet is already stale"))
    if packet.header.op == "SYNC":
        known = base_tables or {}
        for table in packet.tables:
            if table.deltas and (table.name not in known or not table.columns):
                issues.append(
                    format_issue(
                        E_STALE,
                        "SYNC delta without synchronized table schema: {0}".format(
                            table.name or "(unnamed)"
                        ),
                    )
                )
    return issues


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def _reject_newlines(raw: str) -> str:
    """MW v1.2.1 packets are exactly one physical line (SPEC §1).

    Any CR/LF in the raw packet body — including a trailing newline — is an
    ``E_PARSE``. File-reading callers (CLI ``check``/``fmt``/``thread``/``m2h``)
    strip the single final line terminator before calling :func:`parse`.
    """

    if "\n" in raw or "\r" in raw:
        raise ParseError(
            "newlines (\\n, \\r\\n, \\r) are forbidden in a packet: one packet = one physical line"
        )
    return raw


_WIRE_HEADER_DIRECTION_RE = re.compile(
    r"^@H=1\|[^|]*\|[^|]*\|[^|]*\|[^|]*\|[^|]*\|[^|]*\|d=([^|]*)"
)


def _header_direction(line: str) -> str:
    """Best-effort header ``d=`` value; empty when absent or malformed."""

    match = _WIRE_HEADER_DIRECTION_RE.match(line)
    return match.group(1) if match else ""


def _reject_non_ascii(line: str) -> str:
    """SPEC §1: wire is ASCII-only (0x20-0x7E) except for ``d=h>m``.

    Human input (``d=h>m``) may carry raw human text in its fields; every
    other packet (``m>m``, ``m>h`` and a missing/broken ``d=``) is machine
    wire and must stay within printable ASCII. The first offending character
    is reported as ``E_PARSE``.
    """

    if _header_direction(line) == "h>m":
        return line
    for ch in line:
        code = ord(ch)
        if code < 0x20 or code > 0x7E:
            raise ParseError(
                "non-ASCII character U+{0:04X} in packet: wire is ASCII-only".format(
                    code
                )
            )
    return line


def _estimate_tokens(text: str) -> int:
    return (len(text) + 3) // 4


def _fail(
    raw: str,
    errors: Sequence[str],
    warnings: Sequence[str],
) -> ParseResult:
    code, msg = _first_issue(errors)
    err_packet = make_err_packet(raw, code=code, msg=msg)
    return ParseResult(
        ok=False,
        packet=None,
        errors=list(errors),
        warnings=list(warnings),
        used_fallback=False,
        err_packet=err_packet,
        raw=raw,
    )


def _parse_body_segment(
    segment: str,
    fields: Dict[str, str],
    extras: Dict[str, str],
    warnings: List[str],
    errors: List[str],
    *,
    direction: str,
) -> None:
    if segment.startswith("@tbl"):
        # Table segments are parsed separately (need the header op).
        if not segment.startswith("@tbl="):
            errors.append(format_issue(E_PARSE, "malformed @tbl segment"))
        return
    if "=" not in segment:
        errors.append(
            format_issue(E_PARSE, "malformed field segment: {0}".format(segment[:32]))
        )
        return
    key, _, raw_value = segment.partition("=")
    if not key or not _FIELD_KEY_RE.match(key):
        errors.append(
            format_issue(E_PARSE, "bad field name: {0}".format(key[:32] or "(empty)"))
        )
        return
    if key in HEADER_KEYS:
        errors.append(
            format_issue(E_PARSE, "unexpected header key in body: {0}=".format(key))
        )
        return
    if raw_value.startswith('"'):
        try:
            value = _parse_quoted_value(raw_value)
        except WireError as exc:
            errors.append(format_issue(E_PARSE, "{0}: {1}".format(key, exc.message)))
            return
    else:
        value = raw_value

    base = key.split("(", 1)[0]
    if key in KNOWN_KEYS or (base == "tag_if" and key.endswith(")")):
        if key in fields:
            errors.append(format_issue(E_SCHEMA, "duplicate field: {0}".format(key)))
            return
        fields[key] = value
    else:
        if key in extras:
            errors.append(format_issue(E_SCHEMA, "duplicate field: {0}".format(key)))
            return
        extras[key] = value
        warnings.append(format_issue(W_UNKNOWN, "unknown field: {0}".format(key)))

    # Compatibility rule: human-only h>m fields require d=h>m.
    if base in HUMAN_ONLY_KEYS and direction != "h>m":
        errors.append(
            format_issue(
                E_SCHEMA, "{0} is allowed only with d=h>m".format(base)
            )
        )
        return

    if key in STRICTNESS_VALUES:
        allowed = STRICTNESS_VALUES[key]
        if value not in allowed:
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "{0} must be {1}, got {2!r}".format(
                        key, "|".join(allowed), value[:32]
                    ),
                )
            )
    elif base == "tag_if" and key.endswith(")"):
        if value == "":
            errors.append(format_issue(E_SCHEMA, "tag_if value must not be empty"))
    elif key == "spec_ver":
        if value not in SUPPORTED_SPEC_VERSIONS:
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "unsupported spec_ver={0} (expected {1})".format(
                        value, "|".join(SUPPORTED_SPEC_VERSIONS)
                    ),
                )
            )
    elif key == "stop":
        if value not in ("on_ambiguity", "on_missing"):
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "stop must be on_ambiguity|on_missing, got {0!r}".format(value[:32]),
                )
            )
    elif key == "lang":
        if not LANG_RE.fullmatch(value):
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "lang must be two lowercase Latin letters (ISO 639-1), got {0!r}".format(
                        value[:32]
                    ),
                )
            )
    elif key == "tone":
        if not value:
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "tone must be a numeric equalizer scale over {0}, got ''".format(
                        "|".join(HUMAN_STATE_KEYS)
                    ),
                )
            )
        else:
            _parse_human_scales(value, errors, field_name="tone")


def parse(
    text: str,
    *,
    refs: Optional[Refs] = None,
    max_bytes: Optional[int] = None,
    check_env: bool = True,
    root: Optional[str] = None,
    allow_env: Sequence[str] = (),
    base_tables: Optional[Mapping[str, WireTable]] = None,
) -> ParseResult:
    """Parse and validate one MW v1.2.1 packet.

    ``refs`` (or ``root``/``allow_env``) enables reference validation in
    ``in=``/``ref=``. ``base_tables`` supplies table schemas/bases for
    delta-only tables. ``max_bytes`` enforces the channel byte limit
    (``E_BUDGET``). Any violation returns ``ok=False`` with ``packet=None``
    and an ``err_packet`` (op=ERR) — no half-parse.
    """

    raw = "" if text is None else str(text)
    errors: List[str] = []
    warnings: List[str] = []

    if refs is None and root is not None:
        refs = Refs(root=root, allow_env=allow_env)

    if max_bytes is not None:
        size = len(raw.encode("utf-8"))
        if size > max_bytes:
            errors.append(
                format_issue(
                    E_BUDGET,
                    "packet is {0} bytes, channel limit is {1}".format(size, max_bytes),
                )
            )
            return _fail(raw, errors, warnings)

    try:
        line = _reject_newlines(raw)
        line = _reject_non_ascii(line)
        segments = _scan_and_split_fields(line)
        header = _parse_header(segments)
    except WireError as exc:
        errors.append(format_issue(exc.code, exc.message))
        return _fail(raw, errors, warnings)

    fields: Dict[str, str] = {}
    extras: Dict[str, str] = {}
    human: Dict[str, int] = {}
    tables: List[WireTable] = []
    table_values: List[str] = []

    for segment in segments[1 + len(HEADER_KEYS) :]:
        if segment.startswith("@tbl="):
            table_values.append(segment[len("@tbl=") :])
            continue
        _parse_body_segment(
            segment,
            fields,
            extras,
            warnings,
            errors,
            direction=header.dir_mode,
        )

    # Tables (in packet order).
    for table_value in table_values:
        try:
            table = _parse_table_value(
                table_value, op=header.op, base_tables=base_tables
            )
            tables.append(table)
        except WireError as exc:
            errors.append(format_issue(exc.code, exc.message))

    # Semantic checks (SPEC §3-§5).
    def has(key: str) -> bool:
        return bool(str(fields.get(key, "")).strip())

    for ctx_key in ("ctx", "ctx_id"):
        if ctx_key in fields and not _CTX_RE.match(fields[ctx_key]):
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "bad {0} id: {1}".format(ctx_key, fields[ctx_key][:40] or "(empty)"),
                )
            )
    if (
        "ctx" in fields
        and "ctx_id" in fields
        and fields["ctx"] != fields["ctx_id"]
    ):
        errors.append(
            format_issue(
                E_STALE,
                "ctx={0} and ctx_id={1} disagree".format(
                    fields["ctx"], fields["ctx_id"]
                ),
            )
        )

    if "ttl" in fields:
        ttl_match = _TTL_RE.match(fields["ttl"])
        if not ttl_match:
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "bad ttl={0} (expected <digits><s|m|h>)".format(fields["ttl"][:32]),
                )
            )
        elif int(ttl_match.group(1)) == 0:
            errors.append(format_issue(E_STALE, "ttl=0: packet is already stale"))

    if "max" in fields:
        max_match = _MAX_RE.match(fields["max"])
        if not max_match:
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "bad max={0} (expected <N>[t|tok])".format(fields["max"][:32]),
                )
            )
        else:
            limit = int(max_match.group(1))
            estimate = _estimate_tokens(line)
            if estimate > limit:
                errors.append(
                    format_issue(
                        E_BUDGET,
                        "packet is ~{0} tokens, exceeds max={1}".format(estimate, limit),
                    )
                )

    if header.op == "TASK" and not has("goal"):
        errors.append(format_issue(E_MISSING, "TASK requires goal="))

    # Mandatory ``in=`` rule (SPEC §3): a reference is required only when the
    # packet declares the top-level strictness flag ``only_input_data=1``
    # (anti-hallucination mode forbids outside context). ``only_input_data=1``
    # inside ``must=`` is not a top-level field and does not trigger the rule
    # (the §7 exemplar stays valid), and ``@tbl=`` is not an input reference.
    if fields.get("only_input_data") == "1" and not has("in"):
        errors.append(
            format_issue(E_MISSING, "only_input_data=1 requires in= input reference")
        )

    if header.op == "ERR":
        if not has("err"):
            errors.append(format_issue(E_MISSING, "ERR requires err="))
        elif fields["err"] not in ERROR_CODES:
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "unknown err code: {0} (expected {1})".format(
                        fields["err"][:32], "|".join(ERROR_CODES)
                    ),
                )
            )
        if not has("msg"):
            errors.append(format_issue(E_MISSING, "ERR requires msg="))
        if "goal" in fields:
            errors.append(format_issue(E_SCHEMA, "goal is excluded from op=ERR"))

    # Compatibility human-scale field: human=ang:0,irr:0,...
    if "human" in fields:
        parsed_human = _parse_human_scales(fields.pop("human"), errors)
        human.update(parsed_human)

    # Warnings (non-fatal diagnostics kept by the harness).
    for key in ("sum", "out", "must", "no"):
        value = fields.get(key, "")
        if len(value) > INLINE_WARN_CHARS:
            warnings.append(
                format_issue(
                    W_INLINE,
                    "{0} is {1} chars, over {2}; reference it (@art:/@file:) instead".format(
                        key, len(value), INLINE_WARN_CHARS
                    ),
                )
            )
    ref_value = fields.get("ref", "").strip()
    if ref_value and not iter_refs(ref_value):
        warnings.append(
            format_issue(
                W_REF,
                "ref carries no @file:/@art:/@mem:/@env: reference token",
            )
        )

    # Reference validation for in= and compat ref=.
    if refs is not None:
        for field_name in ("in", "ref"):
            value = fields.get(field_name, "")
            if not value:
                continue
            for token in iter_refs(value):
                try:
                    refs.resolve(token)
                except RefError as exc:
                    if exc.code in ("no_store", "no_root"):
                        continue
                    if exc.code == "env_denied" and not check_env:
                        continue
                    errors.append(
                        format_issue(
                            E_SCHEMA,
                            "{0}: {1} ({2})".format(token, exc.message, exc.code),
                        )
                    )

    if errors:
        return _fail(raw, errors, warnings)

    packet = WirePacket(
        header=header,
        fields=fields,
        human=human,
        tables=tables,
        extras=extras,
        raw=raw,
        warnings=list(warnings),
    )
    return ParseResult(
        ok=True,
        packet=packet,
        errors=[],
        warnings=list(warnings),
        used_fallback=False,
        raw=raw,
    )


def _parse_human_scales(
    value: str, errors: List[str], field_name: str = "human"
) -> Dict[str, int]:
    human: Dict[str, int] = {}
    if not value:
        return human
    for part in value.split(","):
        if ":" not in part:
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "bad {0} scale entry: {1}".format(field_name, part[:24]),
                )
            )
            continue
        key, _, val = part.partition(":")
        if key not in HUMAN_STATE_KEYS:
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "unknown {0} scale: {1}".format(field_name, key[:24]),
                )
            )
            continue
        if not val.isdigit() or not (0 <= int(val) <= 100):
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "scale {0} must be 0..100, got {1}".format(key, val[:12]),
                )
            )
            continue
        if key in human:
            errors.append(
                format_issue(
                    E_SCHEMA,
                    "duplicate {0} scale: {1}".format(field_name, key),
                )
            )
            continue
        human[key] = int(val)
    return human
