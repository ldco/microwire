"""Parser and validator for Microwire packets (SPEC.md v1, TZ §2-§4)."""

from __future__ import annotations

import re
from typing import Dict, List, Optional, Sequence, Tuple

from .refs import RefError, Refs, iter_refs
from .types import (
    E_CTX,
    E_HEADER,
    E_MISSING,
    E_MODE,
    E_REF,
    E_SIZE,
    E_TBL,
    E_TRUNC,
    E_U,
    HUMAN_ONLY_KEYS,
    HUMAN_STATE_KEYS,
    KNOWN_KEYS,
    MODES,
    OPERATORS,
    SIGNALS,
    DIR_MODES,
    W_FALLBACK,
    W_INLINE,
    W_REF,
    W_SHIFT,
    W_TEXT,
    W_UNKNOWN,
    ParseResult,
    WireHeader,
    WirePacket,
    WireTable,
    format_issue,
)

FALLBACK_SUMMARY_CHARS = 200
HEADER_SEARCH_NONEMPTY_LINES = 3
INLINE_WARN_CHARS = 240

_CODE_RE = re.compile(r"^([A-Z][A-Z0-9_]*): ")
# Endpoints: TZ grammar is [a-zA-Z0-9_:-]+, plus '+' appears in the TZ examples.
_ENDPOINT = r"[A-Za-z0-9_:+\-]+"
_DIRECTION_RE = re.compile(r"^(" + _ENDPOINT + r")(->|<>)((?:" + _ENDPOINT + r"))$")
_TASK_ID_RE = re.compile(r"^#([A-Za-z0-9_.-]+)$")
_PRIO_RE = re.compile(r"^\^([123])$")
_MODE_RE = re.compile(r"^~([a-z]+)$")
_VERSION_RE = re.compile(r"^v(\d+)$")
_HEADER_PREFIX_RE = re.compile(r"^@H(?:\s|$)")
_KEY_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_-]*):(.*)$")
_QUOTE_MAX_CHARS = 240
_CTX_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,31}$")
_INLINE_KEYS = ("sum", "out", "must", "no")

Line = Tuple[int, str]


# ---------------------------------------------------------------------------
# Markdown fence handling and header location (TZ §4)
# ---------------------------------------------------------------------------


def _is_fence(text: str) -> bool:
    return text.strip().startswith("```")


def _trim_empty(lines: Sequence[Line]) -> List[Line]:
    start = 0
    end = len(lines)
    while start < end and not lines[start][1].strip():
        start += 1
    while end > start and not lines[end - 1][1].strip():
        end -= 1
    return list(lines[start:end])


def _strip_whole_fence(lines: List[Line]) -> List[Line]:
    """Remove a ``` ... ``` wrapper when the whole message is fenced."""

    nonempty = [i for i, (_, text) in enumerate(lines) if text.strip()]
    if len(nonempty) >= 2:
        first, last = nonempty[0], nonempty[-1]
        if _is_fence(lines[first][1]) and _is_fence(lines[last][1]):
            return lines[first + 1 : last]
    return lines


def _fenced_blocks(lines: Sequence[Line]) -> List[List[Line]]:
    blocks: List[List[Line]] = []
    i = 0
    while i < len(lines):
        if _is_fence(lines[i][1]):
            j = i + 1
            while j < len(lines) and not _is_fence(lines[j][1]):
                j += 1
            if j < len(lines):
                blocks.append(list(lines[i + 1 : j]))
                i = j + 1
                continue
        i += 1
    return blocks


def _is_header_line(text: str) -> bool:
    return bool(_HEADER_PREFIX_RE.match(text.lstrip()))


def _fallback(raw: str, errors: Sequence[str], warnings: Sequence[str]) -> ParseResult:
    warning = format_issue(W_FALLBACK, "no @H header found; using plain-text fallback")
    text = raw.strip()
    if len(text) > FALLBACK_SUMMARY_CHARS:
        summary = text[:FALLBACK_SUMMARY_CHARS].rstrip() + "..."
    else:
        summary = text
    packet = WirePacket(
        header=WireHeader(op="OK", priority=None),
        fields={"sum": summary} if summary else {},
        raw=raw,
        warnings=[warning],
    )
    return ParseResult(
        ok=False,
        packet=packet,
        errors=list(errors),
        warnings=list(warnings) + [warning],
        used_fallback=True,
    )


# ---------------------------------------------------------------------------
# Header (TZ §2.1)
# ---------------------------------------------------------------------------


def _parse_header(line_text: str, lineno: int, errors: List[str]) -> WireHeader:
    header = WireHeader()
    tokens = line_text.strip().split()
    if not tokens or tokens[0] != "@H":
        errors.append(format_issue(E_HEADER, "header must start with @H", lineno))
        return header

    idx = 1
    if idx < len(tokens):
        version_match = _VERSION_RE.match(tokens[idx])
        if version_match:
            if version_match.group(1) != "1":
                errors.append(
                    format_issue(
                        E_HEADER,
                        "unsupported protocol version: {0}".format(tokens[idx]),
                        lineno,
                    )
                )
            else:
                header.version = 1
            idx += 1

    rest = tokens[idx:]
    if len(rest) not in (5, 6):
        errors.append(
            format_issue(
                E_HEADER,
                "malformed header: expected 5 fields after @H, got {0}".format(len(rest)),
                lineno,
            )
        )
        return header

    direction_tok, id_tok, op_tok, prio_tok, mode_tok = rest[:5]

    direction_match = _DIRECTION_RE.match(direction_tok)
    if not direction_match:
        errors.append(
            format_issue(E_HEADER, "bad direction: {0}".format(direction_tok), lineno)
        )
    else:
        header.from_ = direction_match.group(1)
        header.direction = direction_match.group(2)
        header.to = direction_match.group(3)

    id_match = _TASK_ID_RE.match(id_tok)
    if not id_match:
        errors.append(format_issue(E_HEADER, "bad task id: {0}".format(id_tok), lineno))
    else:
        header.task_id = id_match.group(1)

    if op_tok not in OPERATORS:
        errors.append(format_issue(E_HEADER, "unknown operator: {0}".format(op_tok), lineno))
    else:
        header.op = op_tok

    prio_match = _PRIO_RE.match(prio_tok)
    if not prio_match:
        errors.append(format_issue(E_HEADER, "bad priority: {0}".format(prio_tok), lineno))
    else:
        header.priority = int(prio_match.group(1))

    mode_match = _MODE_RE.match(mode_tok)
    if not mode_match or mode_match.group(1) not in MODES:
        errors.append(format_issue(E_HEADER, "bad mode: {0}".format(mode_tok), lineno))
    else:
        header.mode = mode_match.group(1)

    if len(rest) == 6:
        dir_tok = rest[5]
        if dir_tok not in DIR_MODES:
            errors.append(
                format_issue(
                    E_MODE,
                    "bad direction mode: {0} (expected h>m, m>h or m>m)".format(dir_tok),
                    lineno,
                )
            )
        else:
            header.dir_mode = dir_tok

    return header


# ---------------------------------------------------------------------------
# Body: fields and @tbl tables (SPEC §5-§6, TZ §2.2)
# ---------------------------------------------------------------------------


def _unescape_char(ch: str) -> str:
    if ch == ",":
        return ","
    if ch == "\\":
        return "\\"
    if ch == "n":
        return "\n"
    return ch


def split_table_row(line: str) -> List[str]:
    """Split one ``@tbl`` data row into cells.

    Supports backslash escapes ``\\,``, ``\\\\`` and ``\\n`` plus CSV-style
    double-quoted fields (``"a,b"``, ``""`` for a literal quote).
    """

    fields: List[str] = []
    buf: List[str] = []
    i = 0
    n = len(line)
    in_quotes = False
    field_started = False
    while i < n:
        ch = line[i]
        if in_quotes:
            if ch == '"':
                if i + 1 < n and line[i + 1] == '"':
                    buf.append('"')
                    i += 2
                    continue
                in_quotes = False
                i += 1
                continue
            if ch == "\\" and i + 1 < n and line[i + 1] in ",n\\":
                buf.append(_unescape_char(line[i + 1]))
                i += 2
                continue
            buf.append(ch)
            i += 1
            continue
        if ch == '"' and not field_started and not buf:
            in_quotes = True
            field_started = True
            i += 1
            continue
        if ch == "\\" and i + 1 < n and line[i + 1] in ",n\\":
            buf.append(_unescape_char(line[i + 1]))
            field_started = True
            i += 2
            continue
        if ch == ",":
            fields.append("".join(buf))
            buf = []
            field_started = False
            i += 1
            continue
        buf.append(ch)
        field_started = True
        i += 1
    fields.append("".join(buf))
    return fields


def _parse_table_spec(inner: str) -> Tuple[Optional[str], List[str]]:
    """Parse the inside of ``@tbl[...]`` into ``(name, columns)``."""

    name: Optional[str] = None
    if ":" in inner:
        name_part, cols_part = inner.split(":", 1)
        name = name_part.strip() or None
    else:
        cols_part = inner
    if not cols_part.strip():
        raise ValueError("table has no columns")
    columns = [col.strip() for col in cols_part.split(",")]
    if not columns or any(not col for col in columns):
        raise ValueError("empty column name in table header")
    return name, columns


def _parse_body(
    lines: Sequence[Line],
    errors: List[str],
    warnings: List[str],
    dir_mode: str = "",
) -> Tuple[
    Dict[str, str],
    Dict[str, str],
    List[WireTable],
    Dict[str, int],
    List[int],
    Dict[str, int],
]:
    fields: Dict[str, str] = {}
    extras: Dict[str, str] = {}
    human: Dict[str, int] = {}
    tables: List[WireTable] = []
    field_lines: Dict[str, int] = {}
    table_lines: List[int] = []

    last_key: Optional[Tuple[str, str]] = None
    current_table: Optional[WireTable] = None

    for lineno, raw_line in lines:
        line = raw_line.rstrip()
        stripped = line.strip()

        if current_table is not None:
            if not stripped:
                current_table = None
                last_key = None
                continue
            if line.lstrip().startswith("@") or _KEY_RE.match(line) or stripped.startswith("!u"):
                current_table = None
                # fall through and handle this line as a normal body line
            else:
                cells = split_table_row(stripped)
                if len(cells) != len(current_table.columns):
                    errors.append(
                        format_issue(
                            E_TBL,
                            "table row has {0} fields, expected {1}".format(
                                len(cells), len(current_table.columns)
                            ),
                            lineno,
                        )
                    )
                else:
                    current_table.rows.append(cells)
                continue

        if not stripped:
            last_key = None
            continue

        if stripped.startswith("!u"):
            last_key = None
            if dir_mode != "h>m":
                errors.append(
                    format_issue(E_MODE, "!u[...] allowed only with h>m", lineno)
                )
                continue
            if not (stripped.startswith("!u[") and stripped.endswith("]")):
                errors.append(format_issue(E_U, "malformed !u block", lineno))
                continue
            inner = stripped[3:-1].strip()
            if not inner:
                errors.append(format_issue(E_U, "empty !u block", lineno))
                continue
            broken = False
            for part in inner.split(","):
                part = part.strip()
                if ":" not in part:
                    errors.append(format_issue(E_U, "bad !u entry: {0}".format(part[:24]), lineno))
                    broken = True
                    break
                scale_key, scale_val = part.split(":", 1)
                scale_key = scale_key.strip()
                scale_val = scale_val.strip()
                if scale_key not in HUMAN_STATE_KEYS:
                    errors.append(format_issue(E_U, "unknown human scale: {0}".format(scale_key[:24]), lineno))
                    broken = True
                    break
                if not scale_val.isdigit() or not (0 <= int(scale_val) <= 100):
                    errors.append(format_issue(E_U, "scale {0} must be 0..100, got {1}".format(scale_key, scale_val[:12]), lineno))
                    broken = True
                    break
                if scale_key in human:
                    errors.append(format_issue(E_U, "duplicate human scale: {0}".format(scale_key), lineno))
                    broken = True
                    break
                human[scale_key] = int(scale_val)
            if broken:
                continue
            continue

        if line.lstrip().startswith("@tbl"):
            last_key = None
            marker = stripped
            if not marker.startswith("@tbl["):
                errors.append(format_issue(E_TBL, "malformed table marker", lineno))
                continue
            if not marker.endswith("]"):
                errors.append(
                    format_issue(E_TRUNC, "unclosed @tbl header", lineno)
                )
                continue
            inner = marker[len("@tbl[") : -1].strip()
            try:
                name, columns = _parse_table_spec(inner)
            except ValueError as exc:
                errors.append(format_issue(E_TBL, str(exc), lineno))
                continue
            current_table = WireTable(name=name, columns=columns, rows=[])
            tables.append(current_table)
            table_lines.append(lineno)
            continue

        if line.lstrip().startswith("@"):
            warnings.append(
                format_issue(
                    W_TEXT,
                    "unknown directive ignored: {0}".format(stripped[:40]),
                    lineno,
                )
            )
            last_key = None
            continue

        key_match = _KEY_RE.match(line)
        if key_match:
            key = key_match.group(1)
            value = key_match.group(2).strip()
            if key in KNOWN_KEYS:
                if key in fields and fields[key]:
                    fields[key] = fields[key] + "\n" + value if value else fields[key]
                else:
                    fields[key] = value
                field_lines.setdefault(key, lineno)
                last_key = ("fields", key)
            else:
                if key in extras and extras[key]:
                    extras[key] = extras[key] + "\n" + value if value else extras[key]
                else:
                    extras[key] = value
                warnings.append(
                    format_issue(W_UNKNOWN, "unknown field: {0}".format(key), lineno)
                )
                last_key = ("extras", key)
            continue

        # Continuation of the previous key (multiline sum:, ask:, out:, err:...).
        if last_key is not None:
            container = fields if last_key[0] == "fields" else extras
            key = last_key[1]
            prev = container.get(key, "")
            container[key] = (prev + "\n" + line) if prev else line
            continue

        warnings.append(
            format_issue(
                W_TEXT,
                "stray text line ignored: {0}".format(stripped[:40]),
                lineno,
            )
        )

    return fields, extras, tables, field_lines, table_lines, human


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def parse(
    text: str,
    *,
    refs: Optional[Refs] = None,
    max_bytes: Optional[int] = None,
    check_env: bool = True,
    root: Optional[str] = None,
    allow_env: Sequence[str] = (),
) -> ParseResult:
    """Parse and validate a Microwire message.

    ``refs`` (or ``root``/``allow_env``) enables reference validation in the
    ``in``/``ref`` fields. ``max_bytes`` enforces the channel size limit
    (``E_SIZE``). ``check_env=False`` skips env-allowlist enforcement in
    reference validation (used by the CLI when no allowlist is supplied).
    """

    if not isinstance(text, str):
        text = "" if text is None else str(text)
    raw = text
    errors: List[str] = []
    warnings: List[str] = []

    if refs is None and root is not None:
        refs = Refs(root=root, allow_env=allow_env)

    if max_bytes is not None:
        size = len(text.encode("utf-8"))
        if size > max_bytes:
            errors.append(
                format_issue(
                    E_SIZE,
                    "packet is {0} bytes, channel limit is {1}".format(size, max_bytes),
                    1,
                )
            )

    lines: List[Line] = [
        (i + 1, line.rstrip("\r")) for i, line in enumerate(text.split("\n"))
    ]
    lines = _trim_empty(_strip_whole_fence(lines))

    header_index = -1
    header_line_no = 1
    if lines:
        if _is_header_line(lines[0][1]):
            header_index = 0
        else:
            # A fenced packet preceded by prose.
            for block in _fenced_blocks(lines):
                trimmed = _trim_empty(block)
                if trimmed and _is_header_line(trimmed[0][1]):
                    lines = trimmed
                    header_index = 0
                    break
            if header_index < 0:
                nonempty_seen = 0
                for idx, (lineno, content) in enumerate(lines):
                    if not content.strip():
                        continue
                    nonempty_seen += 1
                    if nonempty_seen > HEADER_SEARCH_NONEMPTY_LINES:
                        break
                    if _is_header_line(content):
                        header_index = idx
                        header_line_no = lineno
                        if nonempty_seen > 1:
                            warnings.append(
                                format_issue(
                                    W_SHIFT,
                                    "@H header found after preamble; shifted by {0} non-empty line(s)".format(
                                        nonempty_seen - 1
                                    ),
                                    lineno,
                                )
                            )
                        break

    if header_index < 0:
        return _fallback(raw, errors, warnings)

    header_line_no = lines[header_index][0]
    header = _parse_header(lines[header_index][1], header_line_no, errors)
    body_lines = lines[header_index + 1 :]

    fields, extras, tables, field_lines, _table_lines, human = _parse_body(
        body_lines, errors, warnings, header.dir_mode
    )

    # Semantic requirements (SPEC §8, TZ §3.2).
    def has(key: str) -> bool:
        return bool(fields.get(key, "").strip())

    # Direction-mode rules (SPEC §2.1): human-only fields require h>m.
    if header.dir_mode != "h>m":
        for human_key in HUMAN_ONLY_KEYS:
            if human_key in fields:
                errors.append(
                    format_issue(
                        E_MODE,
                        "{0}: allowed only with h>m".format(human_key),
                        field_lines.get(human_key, header_line_no),
                    )
                )
    else:
        # quote: is an optional debug field in h>m (SPEC §2.1): when present
        # it must still fit the 240-char limit.
        quote_value = fields.get("quote", "").strip()
        if quote_value and len(quote_value) > _QUOTE_MAX_CHARS:
            errors.append(
                format_issue(
                    E_U,
                    "quote is {0} chars, max {1}".format(len(quote_value), _QUOTE_MAX_CHARS),
                    field_lines.get("quote", header_line_no),
                )
            )
        sig_value = fields.get("sig", "").strip()
        if sig_value:
            for sig_tok in sig_value.split(","):
                sig_name = sig_tok.strip().lower()
                if not sig_name or sig_name not in SIGNALS:
                    errors.append(
                        format_issue(
                            E_U,
                            "unknown signal: {0}".format(sig_tok.strip()[:24]),
                            field_lines.get("sig", header_line_no),
                        )
                    )

    if header.op == "TASK":
        if not has("out"):
            errors.append(
                format_issue(E_MISSING, "TASK requires out:", header_line_no)
            )
    elif header.op == "OK":
        if not (has("sum") or has("ref")):
            errors.append(
                format_issue(E_MISSING, "OK requires sum: or ref:", header_line_no)
            )
    elif header.op == "ERR":
        if not (has("err") or has("sum")):
            errors.append(
                format_issue(E_MISSING, "ERR requires err: or sum:", header_line_no)
            )
    elif header.op in ("NEED", "ASK"):
        # SPEC §8 is canon: ask: is required for NEED/ASK (sum: is not a substitute).
        if not has("ask"):
            errors.append(
                format_issue(E_MISSING, "{0} requires ask:".format(header.op), header_line_no)
            )

    # Context id validation (SPEC §5, §11).
    if "ctx" in fields:
        ctx_value = fields.get("ctx", "").strip()
        if not _CTX_RE.match(ctx_value):
            errors.append(
                format_issue(
                    E_CTX,
                    "bad ctx id: {0}".format(ctx_value[:40] or "(empty)"),
                    field_lines.get("ctx", header_line_no),
                )
            )

    # Artifacts by reference (SPEC §11): warnings only, never errors.
    for inline_key in _INLINE_KEYS:
        inline_value = fields.get(inline_key, "")
        if len(inline_value) > INLINE_WARN_CHARS:
            warnings.append(
                format_issue(
                    W_INLINE,
                    "{0} is {1} chars, over {2}; reference it (@art:/@file:) instead".format(
                        inline_key, len(inline_value), INLINE_WARN_CHARS
                    ),
                    field_lines.get(inline_key, header_line_no),
                )
            )
    ref_value = fields.get("ref", "").strip()
    if ref_value and not iter_refs(ref_value):
        warnings.append(
            format_issue(
                W_REF,
                "ref: carries no @file:/@art:/@mem:/@env: reference token",
                field_lines.get("ref", header_line_no),
            )
        )

    # Reference validation: only in: and ref: values (SPEC §5).
    if refs is not None:
        for field_name in ("in", "ref"):
            value = fields.get(field_name, "")
            if not value:
                continue
            issue_line = field_lines.get(field_name, header_line_no)
            for token in iter_refs(value):
                try:
                    refs.resolve(token)
                except RefError as exc:
                    if exc.code in ("no_store", "no_root"):
                        # No harness capability configured for this reference kind.
                        continue
                    if exc.code == "env_denied" and not check_env:
                        continue
                    errors.append(
                        format_issue(
                            E_REF,
                            "{0}: {1} ({2})".format(token, exc.message, exc.code),
                            issue_line,
                        )
                    )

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
        ok=not errors,
        packet=packet,
        errors=errors,
        warnings=list(warnings),
        used_fallback=False,
    )
