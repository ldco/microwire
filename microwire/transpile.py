"""Human -> machine (h>m) transpiler for Microwire (SPEC.md §10, TZ-transpiler).

Two halves with a hard boundary:

* deterministic code (stdlib only) computes the human-state scales
  ``!u[...]``, text signatures ``sig:``, the masked ``quote:`` (optional debug
  field, omitted by default) and assembles the packet;
* a light local model (ollama, ``qwen2.5:0.5b`` by default) only supplies
  meaning: ``goal``, ``out``, ``must``, ``no``, ``read``, ``tone``. Numbers
  never come from the model.

The packet is re-parsed with :func:`microwire.parser.parse` before it is
returned; an invalid packet never leaves this module.
"""

from __future__ import annotations

import json
import math
import re
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional

from .parser import parse
from .serializer import serialize
from .types import OPERATORS, WireHeader, WirePacket

# Input normalization and field limits (TZ-transpiler §4-§5).
TEXT_LIMIT = 2000
QUOTE_LIMIT = 240
GOAL_LIMIT = 120
OUT_LIMIT = 60
ITEM_LIMIT = 60
READ_LIMIT = 100
TONE_LIMIT = 60

# Closed vocabulary for ``read:`` (SPEC §10.2).
READ_VOCAB = ("neutral", "praise", "sarcasm", "angry", "hurry", "unclear")
# Closed vocabulary for ``tone:`` directives (SPEC §10.2).
TONE_ALLOWED = ("calm", "action_first", "no_fluff", "warm", "hurry")

SYSTEM_PROMPT = (
    "Ты транспилятор сообщений в Microwire. Верни ТОЛЬКО один JSON-объект, "
    "без текста вокруг и без переносов строк. "
    'Схема: {"goal": "...", "out": "...", "must": [], "no": [], '
    '"read": "neutral", "tone": ""}. '
    "Пиши значения goal, out, must, no НА ЯЗЫКЕ ИСХОДНОГО ТЕКСТА "
    "(любой язык: русский текст — по-русски, английский — по-английски; "
    "не переводи). "
    "goal — что человек хочет, короткая императивная фраза, 2–6 слов "
    "(принимается 1–10, ≤120 символов); "
    "out — что вернуть, коротко (≤60 символов, без новых цифр); "
    "must — массив до 3 обязательных ограничений (слова из текста, ≤60 символов); "
    "no — массив до 3 запретов (слова из текста, ≤60 символов); "
    "read и tone — латиница; "
    "read — одно слово из neutral|praise|sarcasm|angry|hurry|unclear; "
    "tone — директивы тона через запятую из "
    "calm,action_first,no_fluff,warm,hurry (например no_fluff,action_first). "
    "Не выдумывай слова, которых нет в тексте. "
    "Числа не считать. Не придумывай данные. Пояснений не добавлять."
)

# Body field order emitted by the transpiler (SPEC §10.3, TZ-transpiler §6).
_FIELD_ORDER = ("sig", "quote", "goal", "out", "must", "no", "read", "tone")

# Deterministic tone directive derived from ``read:`` when the model gave none
# (SPEC §10.2). Empty mapping -> tone omitted.
_TONE_BY_READ = {
    "angry": "calm,action_first",
    "hurry": "no_fluff,action_first",
    "praise": "warm",
    "neutral": "",
}

# ---------------------------------------------------------------------------
# Dictionaries and regexes (TZ-transpiler §4)
# ---------------------------------------------------------------------------

# PROF patterns are stems matched from a left word boundary only: each stem
# consumes the rest of the word with \w* so inflections (пиздец, блядь, хуйня,
# ебаный, сукин) are caught and fully masked. Right boundary is kept only for
# the standalone "бля" so ordinary "бляха" is not flagged. Prefix-attached
# Russian forms (заебал, охуенно, нахуй, похуй, распиздяй, съебался) are
# matched by explicit prefix + root patterns so ordinary words (себя, небо,
# похудел, выхухоль, потреблять, веб) stay unmasked.
_PROF_PATTERNS = (
    r"бля(?!\w)",
    r"бля[дт]\w*",
    r"(?:за|на|по|про|пере|вы|до|при|у|от|об|под|раз|рас|из|ис)[ъь]?бля[дт]\w*",
    r"ху[йяеёи]\w*",
    r"(?:на|за|вы|до|по|под|при|пере|про|раз|рас|от|у|в|с|ни|не|о|а|об)ху[йяеёи]\w*",
    r"пизд\w*",
    r"(?:за|на|по|под|при|пере|про|вы|до|раз|рас|от|у|с|из|ис|об|вз|в|вс)[ъь]?пизд\w*",
    r"[её]б\w*",
    r"(?:за|на|по|про|пере|вы|до|при|у|от|об|под|раз|рас|из|ис|вз)[ъь]?[её]б\w*",
    r"(?:с|в)[ъь][её]б\w*",
    r"сук[аиеоу]\w*",
    r"fuck\w*",
    r"shit\w*",
    r"bitch\w*",
)

_WARM_PATTERNS = (
    r"молодц\w*",
    r"спас+ибо",
    r"отличн\w*",
    r"супер",
    r"крут\w*",
    r"класс",
    r"здоров\w*",
    r"благодар\w*",
    r"умниц\w*",
    r"то что надо",
)

# Emoji are matched by plain occurrence, not by word boundary.
_WARM_EMOJI = ("👍", "🙏", "❤")

_URGENT_PATTERNS = (
    r"срочн\w*",
    r"немедл\w*",
    r"быстр\w*",
    r"сейчас",
    r"бегом",
    r"скорее",
    r"asap",
    r"горит",
)


def _word_boundary_alt(patterns: tuple) -> "re.Pattern[str]":
    return re.compile(
        r"(?<!\w)(?:" + "|".join(patterns) + r")(?!\w)", re.IGNORECASE
    )


def _left_boundary_alt(patterns: tuple) -> "re.Pattern[str]":
    return re.compile(
        r"(?<!\w)(?:" + "|".join(patterns) + r")", re.IGNORECASE
    )


# Stems consume the whole word via \w*, so PROF is anchored only on the left.
_PROF_RE = _left_boundary_alt(_PROF_PATTERNS)
_WARM_RE = _word_boundary_alt(_WARM_PATTERNS)
_URGENT_RE = _word_boundary_alt(_URGENT_PATTERNS)

# A content word for the meaning sanity check: a Unicode letter token of at
# least 4 letters after lowercasing (SPEC §10.2).
CONTENT_WORD_MIN = 4
# Goal word cap for the sanity check (SPEC §10.2).
MAX_GOAL_WORDS = 10

# Fallback goal segmentation / filler stripping (SPEC §10.2).
_SEGMENT_SPLIT_RE = re.compile(r"[.!?\n]+")
_LEADING_TOKEN_RE = re.compile(r"^([^\W\d_]+)(?:[\s,:;]+|$)", re.UNICODE)
# Leading interjections and particles removed from a fallback-goal segment.
_LEADING_FILLERS = frozenset(
    {
        "ну",
        "а",
        "и",
        "о",
        "эх",
        "ой",
        "ох",
        "ах",
        "ух",
        "эй",
        "ай",
        "эм",
        "гм",
        "кхм",
    }
)
_ELONGATED_VOWELS = frozenset("аэыоиу")

# Unicode letter token (no digits, no underscore).
_WORD_RE = re.compile(r"[^\W\d_]+", re.UNICODE)
# Two identical letters in a row.
_DOUBLE_RE = re.compile(r"([^\W\d_])\1", re.UNICODE)
_CYR_RE = re.compile(r"[А-Яа-яЁё]")
_LAT_RE = re.compile(r"[A-Za-z]")
# Punctuation without a trailing space (next is not whitespace/end/digit).
_PUNCT_RE = re.compile(r"[,.;:](?=[^\s\d])")
_BURST_RE = re.compile(r"!{2,}|\?{2,}")
_BURST3_RE = re.compile(r"!{3,}|\?{3,}")


# ---------------------------------------------------------------------------
# Public data types (TZ-transpiler §3)
# ---------------------------------------------------------------------------


@dataclass
class Analysis:
    """Deterministic code-side measurement of a human message."""

    scales: Dict[str, int]
    signals: List[str]
    quote: str
    prof: bool


@dataclass
class Meaning:
    """Meaning supplied by the model (or by the code fallback)."""

    goal: str = ""
    out: str = ""
    must: List[str] = field(default_factory=list)
    no: List[str] = field(default_factory=list)
    read: str = ""
    tone: str = ""


@dataclass
class TranspileResult:
    """Ready packet text plus its parse result and analysis."""

    text: str
    packet: WirePacket
    analysis: Analysis
    used_model: bool
    raw_meanings: Optional[dict] = None


# ---------------------------------------------------------------------------
# Normalization / truncation helpers
# ---------------------------------------------------------------------------


def _normalize_text(text: Any) -> str:
    """Coerce to text and cut at the last space before the 2000-char limit."""

    if not isinstance(text, str):
        text = "" if text is None else str(text)
    if len(text) <= TEXT_LIMIT:
        return text
    cut = text.rfind(" ", 0, TEXT_LIMIT)
    if cut > 0:
        return text[:cut]
    return text[:TEXT_LIMIT]


def _truncate_at_space(
    text: str, limit: int, *, whole_words: bool = False
) -> str:
    """Cut ``text`` to at most ``limit`` chars, preferring a word boundary.

    With ``whole_words=True`` a single token longer than ``limit`` yields an
    empty string instead of a mid-word cut: ``out``/``must``/``no`` must never
    emit half a word. Other callers (debug ``quote:``) keep the hard cap.
    """

    if len(text) <= limit:
        return text
    cut = text.rfind(" ", 0, limit + 1)
    if cut <= 0:
        return "" if whole_words else text[:limit]
    return text[:cut].rstrip()


def _collapse(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return " ".join(value.split())


# ---------------------------------------------------------------------------
# Analysis (SPEC §10.1, TZ-transpiler §4)
# ---------------------------------------------------------------------------


def _has_caps_word(text: str) -> bool:
    """True when the text contains a shouted all-caps word (>=4 letters).

    SPEC §10.1 / TZ-transpiler §4: ``caps`` fires when
    ``(caps_ratio >= 0.5 and letters >= 4)`` OR there is a fully uppercase
    word of >= 4 letters. This helper implements the second clause, which
    gives the control phrase «СРОЧНО!!! всё сломалось» its ``caps`` signal
    (``caps_ratio = 6/18 = 0.333``, but «СРОЧНО» is a shouted word).
    """

    for word in _WORD_RE.findall(text):
        if len(word) >= 4 and word.isupper():
            return True
    return False


def _count_typo_events(text: str) -> int:
    """Count rush signals: doubled letters, mixed script, glued punct, !!!."""

    events = 0
    for word in _WORD_RE.findall(text):
        doubled = bool(_DOUBLE_RE.search(word))
        mixed = bool(_CYR_RE.search(word) and _LAT_RE.search(word))
        if doubled or mixed:
            # A word counts at most once (TZ §4).
            events += 1
    events += len(_PUNCT_RE.findall(text))
    events += len(_BURST3_RE.findall(text))
    return events


def _scale_value(value: float) -> int:
    return max(0, min(100, int(math.floor(value + 0.5))))


def _mask_profanity(text: str) -> str:
    """Replace every PROF match with its first letter + ``***``."""

    return _PROF_RE.sub(lambda match: match.group(0)[0] + "***", text)


def _build_quote(text: str) -> str:
    line = ""
    for candidate in text.split("\n"):
        if candidate.strip():
            line = candidate
            break
    line = " ".join(line.split())
    # Mask profanity before truncation so a cut never leaks a profane stem.
    return _truncate_at_space(_mask_profanity(line), QUOTE_LIMIT)


def analyze(text: str) -> Analysis:
    """Compute deterministic scales, signatures and masked quote."""

    normalized = _normalize_text(text)

    letters = sum(1 for ch in normalized if ch.isalpha())
    upper = sum(1 for ch in normalized if ch.isalpha() and ch.isupper())
    caps_ratio = (upper / letters) if letters else 0.0
    excl = normalized.count("!")
    ques = normalized.count("?")
    burst = len(_BURST_RE.findall(normalized))

    prof = bool(_PROF_RE.search(normalized))
    warm_hits = len(_WARM_RE.findall(normalized)) + sum(
        normalized.count(emoji) for emoji in _WARM_EMOJI
    )
    urgent_hits = len(_URGENT_RE.findall(normalized))
    typo_events = _count_typo_events(normalized)

    ang = (
        60 * (1 if prof else 0)
        + 25 * min(1.0, excl / 3)
        + 15 * min(1.0, caps_ratio / 0.5)
    )
    irr = (
        35 * min(1.0, ques / 2)
        + 25 * min(1.0, caps_ratio / 0.4)
        + 20 * min(1.0, excl / 2)
    )
    sat = 0 if prof else 35 * warm_hits
    frz = 15 * typo_events + 10 * burst
    urg = (
        35 * min(1.0, urgent_hits)
        + 25 * min(1.0, excl / 2)
        + 20 * min(1.0, caps_ratio / 0.5)
        + 15 * min(1.0, burst)
    )

    scales = {
        "ang": _scale_value(ang),
        "irr": _scale_value(irr),
        "sat": _scale_value(sat),
        "frz": _scale_value(frz),
        "urg": _scale_value(urg),
    }

    signals: List[str] = []
    if (caps_ratio >= 0.5 and letters >= 4) or _has_caps_word(normalized):
        signals.append("caps")
    if prof:
        signals.append("prof")
    if typo_events >= 1:
        signals.append("typo")
    if burst >= 1:
        signals.append("burst")
    if warm_hits >= 1:
        signals.append("warm")

    return Analysis(
        scales=scales,
        signals=signals,
        quote=_build_quote(normalized),
        prof=prof,
    )


# ---------------------------------------------------------------------------
# Meaning post-processing / fallback (SPEC §10.2, TZ-transpiler §5)
# ---------------------------------------------------------------------------


def _clean_read(value: Any) -> str:
    """Return a valid ``read:`` value, or "" when missing/invalid.

    Profanity is masked before validation so a raw profane token can never
    survive even if it somehow matched the vocabulary. An empty result means
    "derive from scales": the transpiler always emits a non-empty ``read:``
    (SPEC §10.2).
    """

    raw = _mask_profanity(_collapse(value)).lower()
    if not raw:
        return ""
    raw = raw[:READ_LIMIT]
    return raw if raw in READ_VOCAB else ""


def _derive_read(analysis: Analysis) -> str:
    """Deterministic ``read:`` fallback from scales (SPEC §10.2)."""

    if analysis.prof or analysis.scales.get("ang", 0) >= 60:
        return "angry"
    if analysis.scales.get("urg", 0) >= 60:
        return "hurry"
    if analysis.scales.get("sat", 0) >= 60:
        return "praise"
    return "neutral"


def _resolve_read(read: str, analysis: Analysis) -> str:
    """Resolve ``read:`` with a deterministic consistency override.

    A missing/invalid model value is derived from the scales. A valid
    non-neutral/non-unclear value (e.g. ``sarcasm``) is preserved. A model
    ``neutral``/``unclear`` is overridden when the deterministic scales give
    clear evidence: anger/profanity -> ``angry``, urgency -> ``hurry``,
    satisfaction -> ``praise``; otherwise the model value stands (SPEC §10.2).
    """

    if read not in READ_VOCAB:
        return _derive_read(analysis)
    if read not in ("neutral", "unclear"):
        return read
    if analysis.prof or analysis.scales.get("ang", 0) >= 60:
        return "angry"
    if analysis.scales.get("urg", 0) >= 60:
        return "hurry"
    if analysis.scales.get("sat", 0) >= 60:
        return "praise"
    return read


def _derive_tone(read: str) -> str:
    """Deterministic ``tone:`` fallback from ``read:`` (SPEC §10.2)."""

    return _TONE_BY_READ.get(read, "")


def _resolve_read_tone(
    read: str, tone: str, analysis: Analysis
) -> "tuple[str, str]":
    """Keep a valid model read/tone; derive what is missing (SPEC §10.2)."""

    resolved_read = _resolve_read(read, analysis)
    resolved_tone = tone or _derive_tone(resolved_read)
    return resolved_read, resolved_tone


def _clean_tone(value: Any) -> str:
    """Filter model tone directives to the closed vocabulary (SPEC §10.2)."""

    raw = _mask_profanity(_collapse(value)).lower()
    cleaned = re.sub(r"[^a-z_,]", "", raw)
    tokens: List[str] = []
    seen = set()
    for token in cleaned.split(","):
        if token in TONE_ALLOWED and token not in seen:
            seen.add(token)
            tokens.append(token)
    return ",".join(tokens)[:TONE_LIMIT].strip(",")


def _content_words(text: str) -> "set[str]":
    """Lowercased Unicode letter tokens of >= 4 letters (punctuation stripped)."""

    return {
        word.lower()
        for word in _WORD_RE.findall(text)
        if len(word) >= CONTENT_WORD_MIN
    }


def _compare_key(text: str) -> str:
    """Case- and punctuation-insensitive key for goal-copy comparisons."""

    return " ".join(re.findall(r"[^\W_]+", text.lower(), re.UNICODE))


def _is_goal_copy(out: str, goal: str) -> bool:
    """True when ``out`` is a copy or rephrase of ``goal``.

    Exact normalized equality triggers the guard. Otherwise ``out`` triggers
    when at least 60% of its content words come from ``goal`` and it adds no
    content word of its own — a 0.5B model's typical "out = goal" or truncated
    goal echo. With no content words in the goal only exact equality counts.
    """

    goal_key = _compare_key(goal)
    if not goal_key:
        return False
    if _compare_key(out) == goal_key:
        return True
    goal_words = _content_words(goal)
    out_words = _content_words(out)
    if not goal_words or not out_words:
        return False
    shared = out_words & goal_words
    return (
        len(shared) * 5 >= len(out_words) * 3
        and not (out_words - goal_words)
    )


def _shares_content_word(goal: str, text: str) -> bool:
    """True when ``goal`` and ``text`` share at least one content word."""

    return bool(_content_words(goal) & _content_words(text))


def _clean_items(
    value: Any, text: str, limit: int = 3, goal: str = ""
) -> List[str]:
    """Sanitize ``must``/``no`` items: mask, cap, ground in the input.

    Each item is collapsed to one line, profanity-masked, cut at a word
    boundary to ITEM_LIMIT and kept only when it shares a content word with
    the input text and is not just the goal echoed back (observed ``no:
    доделай`` when the goal is ``доделай``). Semicolons inside one model item
    are split first so a packed string cannot inject extra entries or bypass
    the item cap; items that fail grounding are dropped, and an all-junk list
    stays empty (SPEC §10.2).
    """

    if isinstance(value, str):
        raw_items: List[Any] = [value]
    elif isinstance(value, (list, tuple)):
        raw_items = list(value)
    else:
        return []
    goal_key = _compare_key(goal)
    cleaned: List[str] = []
    for raw_item in raw_items:
        if not isinstance(raw_item, str):
            continue
        for part in re.split(r";+", raw_item):
            item = _truncate_at_space(
                _mask_profanity(_collapse(part)),
                ITEM_LIMIT,
                whole_words=True,
            )
            if not item:
                continue
            if goal_key and _compare_key(item) == goal_key:
                continue
            if not _shares_content_word(item, text):
                continue
            cleaned.append(item)
            if len(cleaned) >= limit:
                return cleaned
    return cleaned


def _clean_out(value: Any, text: str, goal: str = "") -> str:
    """Sanitize model ``out``: mask profanity, ban invented digits, ≤60 chars.

    ``out`` must not introduce a digit absent from the input (a 0.5B model
    loves inventing numbers); any such value, an empty one, or a copy/rephrase
    of ``goal`` becomes ``"ack"``. Otherwise it is truncated at a word
    boundary to OUT_LIMIT without breaking words.
    """

    out = _mask_profanity(_collapse(value))
    if not out:
        return "ack"
    out_digits = {ch for ch in out if ch.isdigit()}
    text_digits = {ch for ch in text if ch.isdigit()}
    if out_digits - text_digits:
        return "ack"
    out = _truncate_at_space(out, OUT_LIMIT, whole_words=True)
    if not out or _is_goal_copy(out, goal):
        return "ack"
    return out


def _clean_meaning(
    raw: Any, text: str, analysis: Optional[Analysis] = None
) -> Optional[Dict[str, Any]]:
    """Validate and post-process a model meaning dict; None means fallback.

    A model meaning is accepted only when ``goal`` is non-empty, contains at
    least one letter, is 1..10 word tokens after collapse and truncation to
    GOAL_LIMIT, and — regardless of script — shares at least one content word
    with the human input: a 0.5B model occasionally answers with an unrelated
    word (e.g. «контроль»), and a translated or invented goal must not reach
    the packet (SPEC §10.2).

    Every model-provided field is sanitized: profanity is masked everywhere,
    ``out`` is capped and digit-checked, ``must``/``no`` items are capped and
    grounded, ``read`` gets the scale consistency override and ``tone`` is
    filtered to the closed directive vocabulary.
    """

    if not isinstance(raw, dict):
        return None
    if analysis is None:
        analysis = analyze(_normalize_text(text))
    raw_goal = _collapse(raw.get("goal"))
    if not raw_goal:
        return None
    # Never emit raw profanity in the goal, and mask before grounding so an
    # echoed profane word cannot ground a junk goal.
    goal = _mask_profanity(raw_goal)
    goal = _truncate_at_space(goal, GOAL_LIMIT)
    # Require at least one letter and count only letter-bearing tokens, so
    # punctuation-only output ('...', '!!!', '—') is rejected (SPEC §10.2).
    if not _WORD_RE.search(goal):
        return None
    words = [token for token in goal.split() if _WORD_RE.search(token)]
    if not (1 <= len(words) <= MAX_GOAL_WORDS):
        return None
    # The goal must be grounded in the input text for every script: a goal in
    # the source language shares words with the input, a translated or
    # hallucinated one does not (SPEC §10.2).
    if not _shares_content_word(goal, text):
        return None
    return {
        "goal": goal,
        "out": _clean_out(raw.get("out"), text, goal),
        "must": _clean_items(raw.get("must"), text, 3, goal),
        "no": _clean_items(raw.get("no"), text, 3, goal),
        "read": _resolve_read(_clean_read(raw.get("read")), analysis),
        "tone": _clean_tone(raw.get("tone")),
    }


def _meaning_from_cleaned(cleaned: Dict[str, Any]) -> Meaning:
    return Meaning(
        goal=cleaned["goal"],
        out=cleaned["out"],
        must=list(cleaned["must"]),
        no=list(cleaned["no"]),
        read=cleaned["read"],
        tone=cleaned["tone"],
    )


def _is_elongated_vowel_interjection(token: str) -> bool:
    """True for elongated interjections like «ааа», «ыыы», «ооо»."""

    return len(token) >= 2 and all(ch in _ELONGATED_VOWELS for ch in token)


def _strip_leading_fillers(segment: str) -> str:
    """Remove leading interjections/particles; "" if only fillers remain."""

    rest = segment.lstrip()
    while rest:
        match = _LEADING_TOKEN_RE.match(rest)
        if not match:
            break
        token = match.group(1).lower()
        if token not in _LEADING_FILLERS and not _is_elongated_vowel_interjection(
            token
        ):
            break
        rest = rest[match.end() :].lstrip(" ,;:-")
    return rest


def _first_phrase(text: Any) -> str:
    """Fallback goal per SPEC §10.2 / TZ-transpiler §5.

    Split the input on ``[.!?\\n]+``; take the first segment with no PROF
    match (so an angry «Блядь ...!!! Доделай уже наконец» still yields the real
    request), strip leading interjections/particles, collapse spaces, mask
    profanity exactly like ``quote:`` and cut at a word boundary to 120 chars.
    When every segment has profanity, mask and truncate the first usable one.
    """

    normalized = _normalize_text(text)
    segments = [
        segment.strip()
        for segment in _SEGMENT_SPLIT_RE.split(normalized)
        if segment.strip()
    ]
    if not segments:
        return ""
    clean_choice: Optional[str] = None
    profane_choice: Optional[str] = None
    filler_fallback: Optional[str] = None
    for segment in segments:
        stripped = _strip_leading_fillers(segment)
        if not stripped:
            if filler_fallback is None:
                filler_fallback = segment
            continue
        if _PROF_RE.search(segment):
            if profane_choice is None:
                profane_choice = stripped
        else:
            clean_choice = stripped
            break
    chosen = (
        clean_choice
        or profane_choice
        or filler_fallback
        or segments[0]
    )
    phrase = _collapse(chosen)
    phrase = _truncate_at_space(_mask_profanity(phrase), GOAL_LIMIT)
    return phrase


def _fallback_meaning(text: Any) -> Meaning:
    analysis = analyze(_normalize_text(text))
    read = _derive_read(analysis)
    return Meaning(
        goal=_first_phrase(text),
        out="ack",
        read=read,
        tone=_derive_tone(read),
    )


# ---------------------------------------------------------------------------
# Ollama client (SPEC §10.2, TZ-transpiler §5)
# ---------------------------------------------------------------------------


def _extract_content(payload: Any) -> Any:
    """Read message content from an ollama/OpenAI-style response payload."""

    if not isinstance(payload, dict):
        return None
    choices = payload.get("choices")
    if isinstance(choices, list) and choices:
        first = choices[0]
        if isinstance(first, dict):
            message = first.get("message")
            if isinstance(message, dict) and message.get("content") is not None:
                return message.get("content")
    # Native ollama /api/chat shape: {"message": {"content": ...}}.
    message = payload.get("message")
    if isinstance(message, dict):
        return message.get("content")
    return None


def _ollama_chat(
    normalized_text: str, *, host: str, model: str, timeout: float
) -> Optional[dict]:
    url = "{0}/api/chat".format(str(host).rstrip("/"))
    body = {
        "model": model,
        "stream": False,
        "format": "json",
        "options": {"temperature": 0, "num_predict": 200, "num_ctx": 2048},
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": normalized_text},
        ],
    }
    request = urllib.request.Request(
        url,
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = getattr(response, "status", 200)
            raw_bytes = response.read()
        if status != 200:
            return None
        payload = json.loads(raw_bytes.decode("utf-8", errors="replace"))
        content = _extract_content(payload)
        if isinstance(content, dict):
            return content
        if not isinstance(content, str):
            return None
        parsed = json.loads(content)
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        # Any network/timeout/JSON failure is the documented fallback.
        return None


def _meaning_dict_from_model(
    text: Any, *, host: str, model: str, timeout: float
) -> Optional[Dict[str, Any]]:
    normalized = _normalize_text(text)
    raw = _ollama_chat(normalized, host=host, model=model, timeout=timeout)
    return _clean_meaning(raw, normalized)


def meaning_from_model(
    text: str,
    *,
    host: str = "http://127.0.0.1:11434",
    model: str = "qwen2.5:0.5b",
    timeout: float = 10.0,
) -> Meaning:
    """Ask the local model for meaning; fall back to code on any error."""

    cleaned = _meaning_dict_from_model(
        text, host=host, model=model, timeout=timeout
    )
    if cleaned is None:
        return _fallback_meaning(text)
    return _meaning_from_cleaned(cleaned)


# ---------------------------------------------------------------------------
# Packet assembly (SPEC §10.3, TZ-transpiler §6)
# ---------------------------------------------------------------------------


def _order_transpile_text(serialized: str) -> str:
    """Put body lines in SPEC §10.3 order (serializer uses SPEC §5 order)."""

    lines = serialized.rstrip("\n").split("\n")
    if not lines:
        return serialized
    header = lines[0]
    human_lines: List[str] = []
    buckets: Dict[str, List[str]] = {}
    others: List[str] = []
    for line in lines[1:]:
        if line.startswith("!u["):
            human_lines.append(line)
            continue
        key = line.split(":", 1)[0] if ":" in line else ""
        if key in _FIELD_ORDER:
            buckets.setdefault(key, []).append(line)
        else:
            others.append(line)
    ordered: List[str] = [header] + human_lines
    for key in _FIELD_ORDER:
        ordered.extend(buckets.get(key, []))
    ordered.extend(others)
    return "\n".join(ordered) + "\n"


def _normalize_meaning_input(raw: Any) -> Optional[Dict[str, Any]]:
    """Accept a dict (or a JSON object string) from an injected meaning_fn."""

    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except (TypeError, ValueError):
            return None
        if isinstance(parsed, dict):
            return parsed
        return None
    if isinstance(raw, dict):
        return raw
    return None


def transpile(
    text: str,
    *,
    sender: str = "u",
    receiver: str = "hermes",
    task_id: str = "t1",
    op: str = "TASK",
    priority: int = 2,
    mode: str = "std",
    model: str = "qwen2.5:0.5b",
    host: str = "http://127.0.0.1:11434",
    timeout: float = 10.0,
    use_model: bool = True,
    meaning_fn: Optional[Callable[[str], Any]] = None,
    include_quote: bool = False,
) -> TranspileResult:
    """Turn human text into a validated Microwire ``h>m`` packet.

    The body leads with ``!u[...]``, then ``sig:``, ``goal:``, ``out:``,
    ``must:``, ``no:``, ``read:``, ``tone:``. The masked ``quote:`` is an
    optional debug field and is omitted unless ``include_quote=True``.
    """

    if op not in OPERATORS:
        raise ValueError("unknown operator: {0}".format(op))

    normalized = _normalize_text(text)
    analysis = analyze(normalized)

    used_model = False
    raw_meanings: Optional[Dict[str, Any]] = None
    cleaned: Optional[Dict[str, Any]] = None

    if use_model:
        raw_meaning: Any = None
        if meaning_fn is not None:
            try:
                raw_meaning = meaning_fn(normalized)
            except Exception:
                raw_meaning = None
            raw_dict = _normalize_meaning_input(raw_meaning)
        else:
            raw_dict = _meaning_dict_from_model(
                normalized, host=host, model=model, timeout=timeout
            )
        if raw_dict is not None:
            cleaned = _clean_meaning(raw_dict, normalized, analysis)

    if cleaned is not None:
        used_model = True
        raw_meanings = {
            "goal": cleaned["goal"],
            "out": cleaned["out"],
            "must": list(cleaned["must"]),
            "no": list(cleaned["no"]),
            "read": cleaned["read"],
            "tone": cleaned["tone"],
        }
        meaning = _meaning_from_cleaned(cleaned)
    else:
        meaning = _fallback_meaning(normalized)

    read, tone = _resolve_read_tone(meaning.read, meaning.tone, analysis)

    fields: Dict[str, str] = {}
    if analysis.signals:
        fields["sig"] = ",".join(analysis.signals)
    if include_quote:
        fields["quote"] = analysis.quote
    fields["goal"] = meaning.goal
    fields["out"] = meaning.out
    if meaning.must:
        fields["must"] = "; ".join(meaning.must)
    if meaning.no:
        fields["no"] = "; ".join(meaning.no)
    fields["read"] = read
    if tone:
        fields["tone"] = tone

    header = WireHeader(
        from_=sender,
        to=receiver,
        task_id=task_id,
        op=op,
        priority=priority,
        mode=mode,
        dir_mode="h>m",
    )
    packet = WirePacket(header=header, fields=fields, human=dict(analysis.scales))
    # SPEC §10.3 header has no explicit v1 (absence means v1), so omit it.
    result_text = _order_transpile_text(serialize(packet, include_version=False))
    parsed = parse(result_text)
    if not parsed.ok or parsed.packet is None:
        raise RuntimeError(
            "invalid transpiled packet: {0}".format("; ".join(parsed.errors))
        )

    return TranspileResult(
        text=result_text,
        packet=parsed.packet,
        analysis=analysis,
        used_model=used_model,
        raw_meanings=raw_meanings,
    )
