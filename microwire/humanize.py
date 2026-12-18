"""Machine -> human rendering of Microwire packets (m>h untranspile).

``humanize(packet)`` turns a parsed :class:`~microwire.types.WirePacket` back
into a compact human-readable line:

* for ``h>m`` packets — the ``goal`` prefixed with a Russian ``read:``/``tone:``
  hint, e.g. ``(тон: злой; ответ: удовлетворение 60, срочность 20) Доделай уже наконец``;
* for all other packets — a Russian header clause (``Задача #t14.1 от orch к
  sub:auth, приоритет 1, режим min: <goal>``) followed by the meaningful body
  fields and ``@tbl`` tables as comma-separated rows.

Rendering never touches ``packet.raw``: only already-parsed (and sanitized)
fields are echoed, so raw human profanity cannot leak through.
"""

from __future__ import annotations

from typing import Dict, List, Optional, Tuple

from .types import HUMAN_STATE_KEYS, WireHeader, WirePacket, WireTable

# ``read:`` -> Russian hint word (see transpile.READ_VOCAB).
_READ_RU = {
    "angry": "злой",
    "praise": "похвала",
    "hurry": "спешка",
    "neutral": "нейтрально",
    "sarcasm": "сарказм",
    "unclear": "неясно",
}

# ``tone:`` equalizer axes -> readable Russian labels (SPEC §3, v1.3.0).
_TONE_AXIS_RU = {
    "ang": "злость",
    "irr": "раздражение",
    "sat": "удовлетворение",
    "frz": "хаос/опечатки/спешка",
    "urg": "срочность",
}

# Operator -> Russian header label.
_OP_RU = {
    "TASK": "Задача",
    "CTX": "Контекст",
    "ABORT": "Отмена",
    "OK": "Готово",
    "ERR": "Ошибка",
    "NEED": "Нужно",
    "ASK": "Вопрос",
    "SYNC": "Синхронизация",
}

# Body fields for generic (non-h>m) packets: (key, Russian label).
# ``goal`` is rendered as the unlabeled main clause; the rest follow in this
# order (out/must/no right after the goal to match the documented shape).
_GENERIC_FIELD_ORDER: Tuple[Tuple[str, str], ...] = (
    ("out", "вернуть"),
    ("must", "должно"),
    ("no", "нельзя"),
    ("in", "вход"),
    ("ctx", "контекст"),
    ("sum", "итог"),
    ("ask", "вопрос"),
    ("err", "ошибка"),
    ("ref", "ссылки"),
    ("max", "лимит"),
    ("quote", "цитата"),
    ("read", "реакция"),
    ("sig", "сигнатуры"),
    ("tone", "тон"),
    ("agent", "агент"),
    ("tier", "уровень"),
    ("tables", "таблицы"),
)

# Preferred unlabeled main clause when ``goal`` is absent.
_MAIN_FALLBACK_KEYS = ("sum", "ask", "err")


def _one_line(value: object) -> str:
    """Collapse any field value (possibly multiline) into one line."""

    if value is None:
        return ""
    return " ".join(str(value).split())


def _map_token(token: str, mapping: Dict[str, str]) -> str:
    cleaned = token.strip()
    if not cleaned:
        return ""
    return mapping.get(cleaned.lower(), cleaned)


def _read_hint(read_value: str) -> str:
    value = _one_line(read_value)
    if not value:
        return ""
    return _map_token(value, _READ_RU)


def _tone_hint(tone_value: str) -> str:
    """Render the numeric ``tone=`` equalizer as Russian axis labels.

    Parses the same ``axis:integer`` comma-separated notation as the parser
    (axes from ``HUMAN_STATE_KEYS``, integers 0..100, no spaces, no duplicate
    axis). Non-zero axes are shown in canonical order, e.g.
    ``tone=ang:0,irr:0,sat:60,frz:0,urg:20`` -> ``удовлетворение 60, срочность 20``.
    An empty or invalid value renders as "".
    """

    raw = str(tone_value)
    if not raw:
        return ""
    parsed: Dict[str, int] = {}
    for part in raw.split(","):
        if ":" not in part:
            return ""
        key, _, val = part.partition(":")
        if key not in HUMAN_STATE_KEYS or key in parsed:
            return ""
        if not val.isdigit():
            return ""
        number = int(val)
        if not (0 <= number <= 100):
            return ""
        parsed[key] = number
    labels = [
        "{0} {1}".format(_TONE_AXIS_RU[key], parsed[key])
        for key in HUMAN_STATE_KEYS
        if parsed.get(key, 0) > 0
    ]
    return ", ".join(labels)


def _hint_prefix(packet: WirePacket) -> str:
    """Build ``(тон: ...; ответ: ...)`` from ``read:``/``tone:``, or ""."""

    read_hint = _read_hint(packet.fields.get("read", ""))
    tone_hint = _tone_hint(packet.fields.get("tone", ""))
    parts: List[str] = []
    if read_hint:
        parts.append("тон: " + read_hint)
    if tone_hint:
        parts.append("ответ: " + tone_hint)
    if not parts:
        return ""
    return "(" + "; ".join(parts) + ")"


def _header_meta(header: WireHeader) -> str:
    """Russian header clause without the trailing ``: <body>``."""

    clause = _OP_RU.get(header.op, header.op or "Пакет")
    if header.task_id:
        clause += " #" + header.task_id

    direction = ""
    if header.from_ and header.to:
        if header.direction == "<>":
            direction = "между {0} и {1}".format(header.from_, header.to)
        else:
            direction = "от {0} к {1}".format(header.from_, header.to)
    elif header.from_:
        direction = "от {0}".format(header.from_)
    elif header.to:
        direction = "к {0}".format(header.to)
    if direction:
        clause += " " + direction

    extras: List[str] = []
    if header.priority is not None:
        extras.append("приоритет {0}".format(header.priority))
    if header.mode:
        extras.append("режим {0}".format(header.mode.lstrip("~")))
    if extras:
        clause += ", " + ", ".join(extras)
    return clause


def _table_lines(table: WireTable) -> List[str]:
    """Render a table as a ``@tbl name:`` header and comma-separated rows."""

    columns = ",".join(table.columns)
    if table.name:
        lines = ["@tbl {0}: {1}".format(table.name, columns)]
    else:
        lines = ["@tbl: {0}".format(columns)]
    for row in table.rows:
        lines.append(",".join(str(cell) for cell in row))
    return lines


def _humanize_h2m(packet: WirePacket) -> str:
    """Compact Russian line for ``h>m``: read/tone hint + goal."""

    hint = _hint_prefix(packet)
    body = _one_line(packet.fields.get("goal", ""))
    if not body:
        for key in ("out", "sum", "ask", "err"):
            body = _one_line(packet.fields.get(key, ""))
            if body:
                break
    if not hint and not body:
        return ""
    if hint and body:
        return hint + " " + body
    return hint or body


def _humanize_generic(packet: WirePacket) -> str:
    """Russian header clause + labeled fields; tables follow on new lines."""

    header_line = _header_meta(packet.header)
    fields = packet.fields

    main_key: Optional[str] = None
    main_value = _one_line(fields.get("goal", ""))
    if main_value:
        main_key = "goal"
    else:
        for key in _MAIN_FALLBACK_KEYS:
            value = _one_line(fields.get(key, ""))
            if value:
                main_key = key
                main_value = value
                break

    fragments: List[str] = []
    if main_value:
        fragments.append(main_value)

    expected = {"goal", "out", "must", "no", "in", "ctx", "sum", "ask", "err",
                "ref", "max", "quote", "read", "sig", "tone", "agent", "tier",
                "tables"}
    for key, label in _GENERIC_FIELD_ORDER:
        if key == main_key:
            continue
        value = _one_line(fields.get(key, ""))
        if value:
            fragments.append("{0}: {1}".format(label, value))

    # Keep any other body fields (unknown keys in extras, or unexpected
    # known keys) so no meaningful data is silently lost.
    for key in sorted(fields):
        if key not in expected:
            value = _one_line(fields.get(key, ""))
            if value:
                fragments.append("{0}: {1}".format(key, value))
    for key in sorted(packet.extras):
        value = _one_line(packet.extras.get(key, ""))
        if value:
            fragments.append("{0}: {1}".format(key, value))

    if fragments:
        lines = [header_line + ": " + "; ".join(fragments)]
    else:
        lines = [header_line]
    for table in packet.tables:
        lines.extend(_table_lines(table))
    return "\n".join(lines)


def humanize(packet: WirePacket) -> str:
    """Render a parsed Microwire packet as compact human-readable text.

    ``h>m`` packets yield a single Russian line: an optional ``(тон: ...;
    ответ: ...)`` hint derived from ``read:``/``tone:`` followed by the goal.
    All other packets yield a Russian header clause and the meaningful body
    fields, omitting anything missing; ``@tbl`` tables are rendered as
    comma-separated rows. An empty packet renders its header line only.
    """

    if packet.header.dir_mode == "h>m":
        line = _humanize_h2m(packet)
        if line:
            if packet.tables:
                return "\n".join([line] + [
                    rendered
                    for table in packet.tables
                    for rendered in _table_lines(table)
                ])
            return line
    return _humanize_generic(packet)
