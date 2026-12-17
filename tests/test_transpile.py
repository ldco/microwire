"""Tests for the Microwire h>m transpiler (docs/TZ-transpiler.md §8)."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

from microwire import (
    Analysis,
    Meaning,
    TranspileResult,
    WirePacket,
    analyze,
    meaning_from_model,
    parse,
    transpile,
)
from microwire.transpile import (
    SYSTEM_PROMPT,
    _clean_items,
    _clean_out,
    _clean_read,
    _clean_tone,
    _resolve_read,
    _resolve_read_tone,
)

ROOT = Path(__file__).resolve().parent.parent


def strip_eol(text: str) -> str:
    """Strip at most one final line terminator from file/CLI output."""

    if text.endswith("\r\n"):
        return text[:-2]
    if text.endswith("\n") or text.endswith("\r"):
        return text[:-1]
    return text


def parse_wire(text: str):
    return parse(strip_eol(text))

PROF_CHECK_RE = re.compile(
    r"(?<!\w)(?:"
    r"бля(?!\w)|бля[дт]\w*"
    r"|(?:за|на|по|про|пере|вы|до|при|у|от|об|под|раз|рас|из|ис)[ъь]?бля[дт]\w*"
    r"|ху[йяеёи]\w*"
    r"|(?:на|за|вы|до|по|под|при|пере|про|раз|рас|от|у|в|с|ни|не|о|а|об)ху[йяеёи]\w*"
    r"|пизд\w*"
    r"|(?:за|на|по|под|при|пере|про|вы|до|раз|рас|от|у|с|из|ис|об|вз|в|вс)[ъь]?пизд\w*"
    r"|[её]б\w*"
    r"|(?:за|на|по|про|пере|вы|до|при|у|от|об|под|раз|рас|из|ис|вз)[ъь]?[её]б\w*"
    r"|(?:с|в)[ъь][её]б\w*"
    r"|сук[аиеоу]\w*|fuck\w*|shit\w*|bitch\w*"
    r")",
    re.IGNORECASE,
)


def run_cli(*args: str, input_text=None):
    return subprocess.run(
        [sys.executable, "-m", "microwire", *args],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        input=input_text,
    )


class FakeResponse:
    def __init__(self, payload, status=200):
        if isinstance(payload, bytes):
            self._data = payload
        else:
            self._data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.status = status

    def read(self):
        return self._data

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def chat_response(inner):
    content = inner if isinstance(inner, str) else json.dumps(inner, ensure_ascii=False)
    return FakeResponse({"choices": [{"message": {"content": content}}]})


class TestAnalyzeControlPhrases(unittest.TestCase):
    """TZ §4 control phrases with exact threshold assertions."""

    def test_urgent_phrase(self):
        a = analyze("СРОЧНО!!! всё сломалось")
        self.assertIsInstance(a, Analysis)
        self.assertEqual(list(a.scales.keys()), ["ang", "irr", "sat", "frz", "urg"])
        self.assertGreaterEqual(a.scales["urg"], 60)
        self.assertIn("caps", a.signals)
        self.assertIn("burst", a.signals)
        self.assertIs(a.prof, False)
        self.assertEqual(a.scales["sat"], 0)
        for value in a.scales.values():
            self.assertIsInstance(value, int)
            self.assertGreaterEqual(value, 0)
            self.assertLessEqual(value, 100)

    def test_warm_phrase(self):
        a = analyze("о, молодец, то что надо, спассибо")
        self.assertGreaterEqual(a.scales["sat"], 60)
        self.assertIn("warm", a.signals)
        self.assertIn("typo", a.signals)
        self.assertEqual(a.scales["ang"], 0)
        self.assertEqual(a.scales["irr"], 0)
        self.assertFalse(a.prof)
        self.assertLess(a.signals.index("typo"), a.signals.index("warm"))

    def test_profanity_phrase(self):
        a = analyze("ты что, бля, сделал?")
        self.assertTrue(a.prof)
        self.assertGreaterEqual(a.scales["ang"], 60)
        self.assertEqual(a.scales["sat"], 0)
        self.assertIn("prof", a.signals)
        self.assertIn("б***", a.quote)
        self.assertNotIn("бля", a.quote.lower())
        self.assertIsNone(PROF_CHECK_RE.search(a.quote))

    def test_neutral_phrase(self):
        a = analyze("ок")
        self.assertEqual(
            a.scales, {"ang": 0, "irr": 0, "sat": 0, "frz": 0, "urg": 0}
        )
        self.assertEqual(a.signals, [])
        self.assertFalse(a.prof)
        self.assertEqual(a.quote, "ок")

    def test_signals_fixed_order(self):
        a = analyze("ТЫ БЛЯ!!!")
        self.assertEqual(a.signals, ["caps", "prof", "typo", "burst"])
        self.assertEqual(a.scales["ang"], 100)

    def test_caps_rule_ratio_or_full_uppercase_word(self):
        # Ratio < 0.5, but a fully uppercase word of >= 4 letters gives caps.
        a = analyze("привет ВСЕМ")
        self.assertLess(4 / len("приветВСЕМ"), 0.5)
        self.assertIn("caps", a.signals)
        # Ratio < 0.5 and no fully uppercase word -> no caps.
        b = analyze("Привет всем")
        self.assertNotIn("caps", b.signals)


class TestTypoAndBurst(unittest.TestCase):
    """TZ §8 case 2: typo/frz detection."""

    def test_double_letter_spassibo(self):
        a = analyze("спассибо")
        self.assertIn("typo", a.signals)
        self.assertGreaterEqual(a.scales["frz"], 15)

    def test_glued_comma(self):
        a = analyze("слово,слово")
        self.assertIn("typo", a.signals)
        self.assertGreaterEqual(a.scales["frz"], 15)

    def test_mixed_cyrillic_latin_word(self):
        a = analyze("cлово")  # Latin 'c' + Cyrillic 'лово'
        self.assertIn("typo", a.signals)
        self.assertGreaterEqual(a.scales["frz"], 15)

    def test_double_bang_burst(self):
        a = analyze("!!!")
        self.assertIn("burst", a.signals)
        self.assertIn("typo", a.signals)
        self.assertGreaterEqual(a.scales["frz"], 10)

    def test_clean_phrase_has_no_signals(self):
        a = analyze("привет мир")
        self.assertEqual(a.signals, [])
        self.assertEqual(a.scales["frz"], 0)

    def test_decimal_point_is_not_typo(self):
        a = analyze("3.14")
        self.assertNotIn("typo", a.signals)

    def test_single_word_counted_once(self):
        # A word with both a doubled letter and mixed script counts once.
        a = analyze("cпaссибо")  # Latin c and a, Cyrillic п, сс
        self.assertIn("typo", a.signals)
        self.assertEqual(a.scales["frz"], 15)


class TestQuoteMasking(unittest.TestCase):
    """TZ §8 case 3: masking, length, word-boundary truncation."""

    def test_masks_all_profanity_preserving_case(self):
        a = analyze("БЛЯ, ХУЙ")
        self.assertTrue(a.prof)
        self.assertEqual(a.quote, "Б***, Х***")
        self.assertIsNone(PROF_CHECK_RE.search(a.quote))

    def test_masks_english_profanity(self):
        a = analyze("fuck this shit, bitch")
        self.assertTrue(a.prof)
        self.assertEqual(a.quote, "f*** this s***, b***")
        self.assertIsNone(PROF_CHECK_RE.search(a.quote))

    def test_quote_has_no_prof_match(self):
        for text in (
            "ты что, бля, сделал?",
            "пизда, ебать, сука, хуй",
            "fucking shit bitch",
        ):
            with self.subTest(text=text):
                a = analyze(text)
                self.assertLessEqual(len(a.quote), 240)
                self.assertIsNone(PROF_CHECK_RE.search(a.quote))

    def test_long_quote_truncated_at_word_boundary(self):
        long_line = " ".join("слово{0}".format(i) for i in range(100))
        a = analyze(long_line)
        self.assertLessEqual(len(a.quote), 240)
        self.assertTrue(long_line.startswith(a.quote))
        self.assertEqual(long_line[len(a.quote)], " ")
        self.assertEqual(a.quote, a.quote.strip())

    def test_long_quote_without_spaces_cut_by_char(self):
        a = analyze("a" * 500)
        self.assertEqual(len(a.quote), 240)
        self.assertEqual(a.quote, "a" * 240)

    def test_quote_is_first_line_with_collapsed_spaces(self):
        a = analyze("первая    строка\tтекста\nвторая строка")
        self.assertEqual(a.quote, "первая строка текста")

    def test_text_truncated_to_2000_before_analysis(self):
        # Uppercase/urgency after the 2000-char limit must be ignored.
        text = ("а " * 1000) + "СРОЧНО!!!"
        a = analyze(text)
        self.assertEqual(
            a.scales, {"ang": 0, "irr": 0, "sat": 0, "frz": 0, "urg": 0}
        )
        self.assertEqual(a.signals, [])

    def test_prof_inflections_are_masked_in_quote(self):
        cases = (
            ("пиздец, как сломалось", "пизд", "п***, как сломалось"),
            ("ты что, блядь, сделал?", "бляд", "ты что, б***, сделал?"),
            ("хуйня какая-то", "хуйн", "х*** какая-то"),
            ("ебаный в рот, сделай", "ебан", "е*** в рот, сделай"),
            ("сукин сын, сделай", "сукин", "с*** сын, сделай"),
        )
        for text, stem, expected_quote in cases:
            with self.subTest(text=text):
                a = analyze(text)
                self.assertTrue(a.prof)
                self.assertIn("prof", a.signals)
                self.assertEqual(a.quote, expected_quote)
                self.assertNotIn(stem, a.quote.lower())
                self.assertIsNone(PROF_CHECK_RE.search(a.quote))

    def test_prof_inflections_mask_preserves_case(self):
        a = analyze("ПИЗДЕЦ, Ёбаный, СУКИН")
        self.assertTrue(a.prof)
        self.assertEqual(a.quote, "П***, Ё***, С***")

    def test_ordinary_words_are_not_profanity(self):
        for word in (
            "бляха",
            "сукно",
            "суккуб",
            "себя",
            "небо",
            "веб",
            "потреблять",
            "употреблять",
            "похудел",
            "захудалый",
            "прохудиться",
            "выхухоль",
            "пахучий",
            "обед",
            "наехать",
            "разъезд",
            "избегать",
            "ахнуть",
            "ахать",
        ):
            with self.subTest(word=word):
                a = analyze(word)
                self.assertFalse(a.prof)
                self.assertNotIn("prof", a.signals)
                self.assertEqual(a.quote, word)

    def test_prefix_attached_profanity_masked(self):
        cases = (
            ("заебал, сделай отчёт", "з***, сделай отчёт"),
            ("охуенно, сделай отчёт", "о***, сделай отчёт"),
            ("нахуй не надо, сделай отчёт", "н*** не надо, сделай отчёт"),
            ("похуй на всё", "п*** на всё"),
            ("распиздяй, съебался", "р***, с***"),
            ("Хуйню придумал", "Х*** придумал"),
            ("ахуеть, сделай отчёт", "а***, сделай отчёт"),
            ("сделай отчёт, ахуенно", "сделай отчёт, а***"),
            ("Ахуел совсем", "А*** совсем"),
        )
        for text, expected_quote in cases:
            with self.subTest(text=text):
                a = analyze(text)
                self.assertTrue(a.prof)
                self.assertEqual(a.quote, expected_quote)
                self.assertIsNone(PROF_CHECK_RE.search(a.quote))


class TestTranspileWithMeaningFn(unittest.TestCase):
    """TZ §8 case 4: injected meaning function -> golden packet."""

    GOLDEN = (
        '@H=1|f=u|t=hermes|id=t88|op=TASK|p=2|m=std|d=h>m|'
        'goal="принять спассибо"|out=ack|must=молодец|no=надо|'
        'read=praise|sig="typo,warm"|tone=warm|'
        'human="ang:0,irr:0,sat:70,frz:15,urg:0"\n'
    )

    def test_golden_packet(self):
        meaning = {
            "goal": "принять спассибо",
            "out": "ack",
            "must": ["молодец"],
            "no": ["надо"],
            "read": "praise",
            "tone": "warm",
        }
        result = transpile(
            "о, молодец, то что надо, спассибо",
            task_id="t88",
            meaning_fn=lambda text: meaning,
        )
        self.assertIsInstance(result, TranspileResult)
        self.assertIsInstance(result.packet, WirePacket)
        self.assertTrue(result.used_model)
        self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)
        self.assertEqual(result.text, self.GOLDEN)
        self.assertEqual(result.raw_meanings, meaning)
        self.assertEqual(result.packet.human, result.analysis.scales)
        self.assertNotIn("quote", result.packet.fields)
        header = result.packet.header
        self.assertEqual(header.from_, "u")
        self.assertEqual(header.to, "hermes")
        self.assertEqual(header.task_id, "t88")
        self.assertEqual(header.op, "TASK")
        self.assertEqual(header.priority, 2)
        self.assertEqual(header.mode, "std")
        self.assertEqual(header.dir_mode, "h>m")

    def test_body_field_order_follows_spec(self):
        result = transpile(
            "о, молодец, то что надо, спассибо",
            task_id="t88",
            meaning_fn=lambda t: {
                "goal": "молодец",
                "out": "o",
                "must": ["спассибо"],
                "no": ["надо"],
                "read": "praise",
                "tone": "warm",
            },
        )
        lines = result.text.splitlines()
        self.assertEqual(len(lines), 1)
        keys = [part.split("=", 1)[0] for part in lines[0].split("|")[8:]]
        self.assertFalse(any(key == "quote" for key in keys))
        expected = ["goal", "out", "must", "no", "read", "sig", "tone", "human"]
        self.assertEqual([key for key in keys if key in expected], expected)

    def test_body_field_order_with_quote_after_sig(self):
        result = transpile(
            "о, молодец, то что надо, спассибо",
            task_id="t88",
            include_quote=True,
            meaning_fn=lambda t: {
                "goal": "молодец",
                "out": "o",
                "must": ["спассибо"],
                "no": ["надо"],
                "read": "praise",
                "tone": "warm",
            },
        )
        lines = result.text.splitlines()
        self.assertEqual(len(lines), 1)
        keys = [part.split("=", 1)[0] for part in lines[0].split("|")[8:]]
        expected = ["goal", "out", "must", "no", "quote", "read", "sig", "tone", "human"]
        self.assertEqual([key for key in keys if key in expected], expected)

    def test_meaning_fn_receives_normalized_text(self):
        seen = []

        def meaning_fn(text):
            seen.append(text)
            return {"goal": "сделай отчёт", "out": "o"}

        result = transpile("сделай отчёт", meaning_fn=meaning_fn)
        self.assertEqual(seen, ["сделай отчёт"])
        self.assertTrue(result.used_model)
        self.assertEqual(result.packet.fields["goal"], "сделай отчёт")
        self.assertEqual(result.packet.fields["out"], "o")

    def test_meaning_fn_overrides_network(self):
        with mock.patch(
            "urllib.request.urlopen",
            side_effect=AssertionError("network must not be called"),
        ):
            result = transpile(
                "сделай отчёт",
                meaning_fn=lambda t: {"goal": "сделай отчёт", "out": "o"},
            )
        self.assertTrue(result.used_model)
        self.assertTrue(parse_wire(result.text).ok)

    def test_meaning_fn_valid_json_string_accepted(self):
        payload = json.dumps(
            {"goal": "сделай отчёт", "out": "o"}, ensure_ascii=False
        )
        result = transpile("сделай отчёт", meaning_fn=lambda t: payload)
        self.assertTrue(result.used_model)
        self.assertEqual(result.packet.fields["goal"], "сделай отчёт")

    def test_must_no_cleanup_and_limits(self):
        result = transpile(
            "сделай привет",
            meaning_fn=lambda t: {
                "goal": "сделай отчёт",
                "out": "o",
                "must": [" привет\n мир ", "привет", "привет", "привет"],
                "no": [" привет ", 5, "привет"],
            },
        )
        fields = result.packet.fields
        self.assertEqual(fields["must"], "привет мир; привет; привет")
        self.assertEqual(fields["no"], "привет; привет")

    def test_goal_out_truncated_to_limits(self):
        long_word = "слово" + "о" * 20
        long_goal = "слово " + " ".join([long_word] * 9)
        long_out = "ответ " * 30
        result = transpile(
            "слово привет",
            meaning_fn=lambda t: {"goal": long_goal, "out": long_out},
        )
        self.assertTrue(result.used_model)
        self.assertLessEqual(len(result.packet.fields["goal"]), 120)
        self.assertLessEqual(len(result.packet.fields["out"]), 60)
        self.assertEqual(
            result.packet.fields["goal"],
            "слово " + " ".join([long_word] * 4),
        )
        self.assertEqual(
            result.packet.fields["out"],
            " ".join(["ответ"] * 10),
        )

    def test_read_invalid_derived_from_scales(self):
        result = transpile(
            "привет",
            meaning_fn=lambda t: {
                "goal": "привет",
                "out": "o",
                "read": "SMUG",
                "tone": "No_Fluff!!!,!! ,action_first?? 123",
            },
        )
        fields = result.packet.fields
        # Invalid read -> deterministic derivation (neutral scales -> neutral);
        # a valid model tone is preserved.
        self.assertEqual(fields["read"], "neutral")
        self.assertEqual(fields["tone"], "no_fluff,action_first")
        self.assertLessEqual(len(fields["tone"]), 60)
        self.assertRegex(fields["tone"], r"^[a-z_,]+$")

    def test_read_vocabulary_is_lowercased(self):
        result = transpile(
            "привет",
            meaning_fn=lambda t: {"goal": "привет", "out": "o", "read": "PraIsE"},
        )
        self.assertEqual(result.packet.fields["read"], "praise")

    def test_tone_deduplicated_to_allowed_vocab(self):
        result = transpile(
            "привет",
            meaning_fn=lambda t: {
                "goal": "привет",
                "out": "o",
                "read": "praise",
                "tone": " " + "warm," * 100 + "unknown",
            },
        )
        tone = result.packet.fields["tone"]
        self.assertLessEqual(len(tone), 60)
        self.assertEqual(tone, "warm")


class TestTranspileFallback(unittest.TestCase):
    """TZ §8 case 5: None / non-dict / broken JSON -> fallback."""

    FALLBACK_TEXT = (
        '@H=1|f=u|t=hermes|id=t1|op=TASK|p=2|m=std|d=h>m|'
        'goal="сделай отчёт"|out=ack|read=neutral|'
        'human="ang:0,irr:0,sat:0,frz:0,urg:0"\n'
    )

    def test_bad_meaning_values_fallback(self):
        cases = [
            ("none", lambda t: None),
            ("int", lambda t: 42),
            ("list", lambda t: ["goal"]),
            ("broken_json", lambda t: "{not json"),
            ("empty_goal", lambda t: {"goal": "", "out": "x"}),
            ("blank_goal", lambda t: {"goal": "   \n ", "out": "x"}),
            ("non_dict_json", lambda t: "[1, 2]"),
        ]
        for name, fn in cases:
            with self.subTest(case=name):
                result = transpile("сделай отчёт. подробно", meaning_fn=fn)
                self.assertFalse(result.used_model)
                self.assertIsNone(result.raw_meanings)
                self.assertEqual(result.text, self.FALLBACK_TEXT)
                self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)
                fields = result.packet.fields
                self.assertEqual(fields["goal"], "сделай отчёт")
                self.assertEqual(fields["out"], "ack")
                self.assertEqual(fields["read"], "neutral")
                for key in ("must", "no", "tone", "quote"):
                    self.assertNotIn(key, fields)

    def test_meaning_fn_exception_fallback(self):
        def boom(text):
            raise RuntimeError("boom")

        result = transpile("сделай отчёт", meaning_fn=boom)
        self.assertFalse(result.used_model)
        self.assertTrue(parse_wire(result.text).ok)
        self.assertEqual(result.packet.fields["goal"], "сделай отчёт")
        self.assertEqual(result.packet.fields["out"], "ack")

    def test_use_model_false_is_offline(self):
        with mock.patch(
            "urllib.request.urlopen",
            side_effect=AssertionError("network must not be called"),
        ):
            result = transpile("сделай отчёт", use_model=False)
        self.assertFalse(result.used_model)
        self.assertIsNone(result.raw_meanings)
        self.assertTrue(parse_wire(result.text).ok)
        self.assertEqual(result.packet.fields["goal"], "сделай отчёт")
        self.assertEqual(result.packet.fields["out"], "ack")

    def test_fallback_goal_first_phrase_truncated(self):
        long_phrase = " ".join(["слово"] * 50) + ". Потом"
        result = transpile(long_phrase, use_model=False)
        goal = result.packet.fields["goal"]
        self.assertLessEqual(len(goal), 120)
        self.assertEqual(goal, " ".join(["слово"] * 20))

    def test_model_errors_fallback(self):
        def url_fail(req, timeout=None):
            raise urllib.error.URLError("connection refused")

        def http_500(req, timeout=None):
            return FakeResponse({"error": "boom"}, status=500)

        def broken_json(req, timeout=None):
            return chat_response('{"goal": ')

        def empty_goal(req, timeout=None):
            return chat_response({"goal": "", "out": "x"})

        def bad_outer(req, timeout=None):
            return FakeResponse(b"not json at all")

        for name, fn in (
            ("urlerror", url_fail),
            ("http_500", http_500),
            ("broken_json", broken_json),
            ("empty_goal", empty_goal),
            ("bad_outer", bad_outer),
        ):
            with self.subTest(case=name):
                with mock.patch("urllib.request.urlopen", side_effect=fn):
                    result = transpile("Сделай отчёт. И ещё")
                self.assertFalse(result.used_model)
                self.assertIsNone(result.raw_meanings)
                self.assertTrue(parse_wire(result.text).ok)
                self.assertEqual(result.packet.fields["goal"], "Сделай отчёт")
                self.assertEqual(result.packet.fields["out"], "ack")
                self.assertEqual(result.packet.fields["read"], "neutral")
                for key in ("must", "no", "tone", "quote"):
                    self.assertNotIn(key, result.packet.fields)

    def test_meaning_from_model_fallback(self):
        with mock.patch(
            "urllib.request.urlopen",
            side_effect=urllib.error.URLError("no ollama"),
        ):
            meaning = meaning_from_model("Сделай отчёт. Потом")
        self.assertIsInstance(meaning, Meaning)
        self.assertEqual(meaning.goal, "Сделай отчёт")
        self.assertEqual(meaning.out, "ack")
        self.assertEqual(meaning.must, [])
        self.assertEqual(meaning.no, [])
        self.assertEqual(meaning.read, "neutral")
        self.assertEqual(meaning.tone, "")


class TestModelClient(unittest.TestCase):
    """TZ §8 case 7 plus the ollama request/response contract (TZ §5)."""

    def test_request_body_matches_tz(self):
        captured = {}

        def fake_urlopen(request, timeout=None):
            captured["url"] = request.full_url
            captured["timeout"] = timeout
            captured["headers"] = {
                k.lower(): v for k, v in request.header_items()
            }
            captured["body"] = json.loads(request.data.decode("utf-8"))
            return chat_response({"goal": "привет", "out": "o", "read": "neutral"})

        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            result = transpile(
                "привет",
                host="http://localhost:9999",
                model="tiny",
                timeout=3.5,
            )

        self.assertTrue(result.used_model)
        self.assertEqual(captured["url"], "http://localhost:9999/api/chat")
        self.assertEqual(captured["timeout"], 3.5)
        self.assertEqual(captured["headers"]["content-type"], "application/json")
        self.assertEqual(
            captured["body"],
            {
                "model": "tiny",
                "stream": False,
                "format": "json",
                "options": {
                    "temperature": 0,
                    "num_predict": 200,
                    "num_ctx": 2048,
                },
                "messages": [
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": "привет"},
                ],
            },
        )

    def test_user_content_truncated_to_2000_at_space(self):
        captured = {}

        def fake_urlopen(request, timeout=None):
            captured["body"] = json.loads(request.data.decode("utf-8"))
            return chat_response({"goal": "привет", "out": "o"})

        long_text = "привет " * 400  # 2800 chars
        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            transpile(long_text)
        user_content = captured["body"]["messages"][1]["content"]
        self.assertLessEqual(len(user_content), 2000)
        self.assertEqual(user_content, "привет " * 284 + "привет")

    def test_native_ollama_response_shape(self):
        inner = {"goal": "привет", "out": "o", "must": [], "no": [], "read": "hurry", "tone": ""}

        def fake_urlopen(request, timeout=None):
            return FakeResponse(
                {"model": "tiny", "message": {"role": "assistant", "content": json.dumps(inner, ensure_ascii=False)}, "done": True}
            )

        with mock.patch("urllib.request.urlopen", side_effect=fake_urlopen):
            result = transpile("привет")
        self.assertTrue(result.used_model)
        self.assertEqual(result.packet.fields["goal"], "привет")
        self.assertEqual(result.packet.fields["read"], "hurry")

    def test_dirty_model_output_is_post_processed(self):
        inner = {
            "goal": "  Сделай   отчёт \n за неделю  ",
            "out": "  таблица  ",
            "must": [" отчёт\n за ", "неделю", "выдумка", "ещё"],
            "no": ["неделю не трогать"],
            "read": "PRAISE",
            "tone": "No_Fluff!!!,!! ,action_first?? 123",
        }
        with mock.patch(
            "urllib.request.urlopen", return_value=chat_response(inner)
        ):
            result = transpile("сделай отчёт по продажам за неделю")
        self.assertTrue(result.used_model)
        fields = result.packet.fields
        self.assertEqual(fields["goal"], "Сделай отчёт за неделю")
        self.assertEqual(fields["out"], "таблица")
        self.assertEqual(fields["must"], "отчёт за; неделю")
        self.assertEqual(fields["no"], "неделю не трогать")
        self.assertEqual(fields["read"], "praise")
        self.assertEqual(fields["tone"], "no_fluff,action_first")
        self.assertIsNotNone(result.raw_meanings)
        raw = result.raw_meanings or {}
        self.assertEqual(raw["must"], ["отчёт за", "неделю"])

    def test_system_prompt_requirements(self):
        for needle in (
            "Microwire",
            "JSON",
            "goal",
            "out",
            "must",
            "no",
            "read",
            "tone",
            "neutral",
            "praise",
            "sarcasm",
            "angry",
            "hurry",
            "unclear",
            "no_fluff,action_first",
            "calm,action_first,no_fluff,warm,hurry",
            "120",
            "≤60",
            "2–6",
            "Не выдумывай слова",
        ):
            self.assertIn(needle, SYSTEM_PROMPT)

    def test_system_prompt_values_stay_in_source_language(self):
        self.assertIn("НА ЯЗЫКЕ ИСХОДНОГО ТЕКСТА", SYSTEM_PROMPT)
        self.assertIn("не переводи", SYSTEM_PROMPT)
        self.assertIn("read и tone — латиница", SYSTEM_PROMPT)
        self.assertIn("2–6", SYSTEM_PROMPT)
        self.assertIn("1–10", SYSTEM_PROMPT)
        self.assertNotIn("ПО-АНГЛИЙСКИ", SYSTEM_PROMPT)
        self.assertNotIn("на английском", SYSTEM_PROMPT)
        self.assertNotIn("finish the landing page", SYSTEM_PROMPT)
        self.assertNotIn("short report", SYSTEM_PROMPT)

    def test_meaning_from_model_success(self):
        inner = {
            "goal": "привет",
            "out": "o",
            "must": ["привет мир"],
            "no": ["привет мир"],
            "read": "praise",
            "tone": "warm",
        }
        with mock.patch(
            "urllib.request.urlopen", return_value=chat_response(inner)
        ):
            meaning = meaning_from_model("привет")
        self.assertIsInstance(meaning, Meaning)
        self.assertEqual(meaning.goal, "привет")
        self.assertEqual(meaning.out, "o")
        self.assertEqual(meaning.must, ["привет мир"])
        self.assertEqual(meaning.no, ["привет мир"])
        self.assertEqual(meaning.read, "praise")
        self.assertEqual(meaning.tone, "warm")


class TestTranspileOptions(unittest.TestCase):
    """TZ §6/§9: op validation and header options."""

    def test_unknown_operator_raises_value_error(self):
        with self.assertRaises(ValueError):
            transpile("привет", op="NOPE", use_model=False)

    def test_unknown_operator_checked_before_network(self):
        with mock.patch(
            "urllib.request.urlopen",
            side_effect=AssertionError("network must not be called"),
        ):
            with self.assertRaises(ValueError):
                transpile("привет", op="NOPE")

    def test_custom_header_options(self):
        result = transpile(
            "ок",
            sender="alice",
            receiver="bob",
            task_id="t42.1",
            op="CTX",
            priority=1,
            mode="safe",
            use_model=False,
        )
        self.assertTrue(parse_wire(result.text).ok)
        header = result.packet.header
        self.assertEqual(header.from_, "alice")
        self.assertEqual(header.to, "bob")
        self.assertEqual(header.task_id, "t42.1")
        self.assertEqual(header.op, "CTX")
        self.assertEqual(header.priority, 1)
        self.assertEqual(header.mode, "safe")
        self.assertEqual(header.dir_mode, "h>m")
        self.assertEqual(
            result.text.splitlines()[0].split("|goal=")[0],
            "@H=1|f=alice|t=bob|id=t42.1|op=CTX|p=1|m=safe|d=h>m",
        )

    def test_invalid_packet_raises_runtime_error(self):
        # The self-check guard must reject a packet the parser refuses.
        with mock.patch(
            "microwire.transpile.serialize", return_value="@H=1|broken\n"
        ):
            with self.assertRaises(RuntimeError):
                transpile("ок", use_model=False)


class TestCliTranspile(unittest.TestCase):
    """TZ §8 case 8: CLI subcommand."""

    def test_cli_stdin_no_model(self):
        proc = run_cli(
            "transpile",
            "--from",
            "u",
            "--to",
            "hermes",
            "--id",
            "t1",
            "--no-model",
            "-",
            input_text="сделай отчёт",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stderr, "")
        self.assertTrue(
            proc.stdout.startswith("@H=1|f=u|t=hermes|id=t1|op=TASK"), proc.stdout
        )
        self.assertTrue(proc.stdout.endswith("\n"))
        self.assertIn("d=h>m", proc.stdout.splitlines()[0])
        self.assertIn('goal="сделай отчёт"', proc.stdout)
        self.assertIn("out=ack", proc.stdout)
        self.assertIn("read=neutral", proc.stdout)
        self.assertNotIn("quote=", proc.stdout)
        self.assertTrue(parse_wire(proc.stdout).ok)

    def test_cli_with_quote_flag(self):
        proc = run_cli(
            "transpile",
            "--from",
            "u",
            "--to",
            "hermes",
            "--id",
            "t1",
            "--no-model",
            "--with-quote",
            "-",
            input_text="ты что, бля, сделал?",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn('quote="ты что, б***, сделал?"', proc.stdout)
        self.assertIsNone(PROF_CHECK_RE.search(proc.stdout))
        self.assertTrue(parse_wire(proc.stdout).ok)

    def test_cli_default_omits_quote_and_raw_text(self):
        proc = run_cli(
            "transpile",
            "--from",
            "u",
            "--to",
            "hermes",
            "--id",
            "t1",
            "--no-model",
            "-",
            input_text="Блядь!!! Доделай уже наконец",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("quote=", proc.stdout)
        self.assertNotIn("Блядь", proc.stdout)
        self.assertIn("read=angry", proc.stdout)
        self.assertIn('tone="calm,action_first"', proc.stdout)
        self.assertIsNone(PROF_CHECK_RE.search(proc.stdout))
        self.assertTrue(parse_wire(proc.stdout).ok)

    def test_cli_file_input(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "human.txt"
            path.write_text("спассибо за работу", encoding="utf-8")
            proc = run_cli(
                "transpile",
                "--from",
                "u",
                "--to",
                "hermes",
                "--id",
                "t9",
                "--no-model",
                str(path),
            )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(
            proc.stdout.startswith("@H=1|f=u|t=hermes|id=t9|op=TASK")
        )
        self.assertIn('sig="typo,warm"', proc.stdout)
        self.assertTrue(parse_wire(proc.stdout).ok)

    def test_cli_missing_file_exit_2(self):
        missing = os.path.join(tempfile.gettempdir(), "microwire-no-such-file.txt")
        proc = run_cli(
            "transpile",
            "--from",
            "u",
            "--to",
            "hermes",
            "--id",
            "t1",
            "--no-model",
            missing,
        )
        self.assertEqual(proc.returncode, 2)
        self.assertNotEqual(proc.stderr.strip(), "")
        self.assertEqual(proc.stdout, "")

    def test_cli_bad_operator_exit_2(self):
        proc = run_cli(
            "transpile",
            "--from",
            "u",
            "--to",
            "hermes",
            "--id",
            "t1",
            "--op",
            "NOPE",
            "--no-model",
            "-",
            input_text="привет",
        )
        self.assertEqual(proc.returncode, 2)
        self.assertNotEqual(proc.stderr.strip(), "")

    def test_cli_options_passed_through(self):
        proc = run_cli(
            "transpile",
            "--from",
            "u",
            "--to",
            "hermes",
            "--id",
            "t3",
            "--op",
            "CTX",
            "--prio",
            "1",
            "--mode",
            "safe",
            "--no-model",
            "-",
            input_text="ок",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(
            proc.stdout.startswith("@H=1|f=u|t=hermes|id=t3|op=CTX|p=1|m=safe|d=h>m")
        )
        self.assertTrue(parse_wire(proc.stdout).ok)

    def test_cli_parser_description(self):
        proc = run_cli("--help")
        self.assertEqual(proc.returncode, 0)
        self.assertIn("Microwire protocol engine", proc.stdout)


class TestMeaningSanityAndFallbackGoal(unittest.TestCase):
    """SPEC §10.2: grounded model goal, masked fallback goal selection."""

    ANGRY_TEXT = (
        "Блядь ну что это за пиздец!!! Доделай уже наконец !!!!!! "
        "Ааааааа!!!!! Блядь!!!!"
    )

    def test_garbage_model_goal_rejected_full_fallback(self):
        garbage = {
            "goal": "контроль",
            "out": "сделать",
            "must": ["быстро"],
            "no": ["лениться"],
            "read": "angry",
            "tone": "no_fluff",
        }
        result = transpile(self.ANGRY_TEXT, meaning_fn=lambda t: garbage)
        self.assertFalse(result.used_model)
        self.assertIsNone(result.raw_meanings)
        fields = result.packet.fields
        self.assertEqual(fields["goal"], "Доделай уже наконец")
        self.assertIn("Доделай", fields["goal"])
        self.assertEqual(fields["out"], "ack")
        self.assertEqual(fields["read"], "angry")
        self.assertEqual(fields["tone"], "calm,action_first")
        for key in ("must", "no", "quote"):
            self.assertNotIn(key, fields)
        self.assertIsNone(PROF_CHECK_RE.search(fields["goal"]))
        self.assertIsNone(PROF_CHECK_RE.search(result.text))
        parsed = parse_wire(result.text)
        self.assertTrue(parsed.ok, parsed.errors)

    def test_angry_text_end_to_end_offline(self):
        result = transpile(self.ANGRY_TEXT, use_model=False)
        self.assertFalse(result.used_model)
        fields = result.packet.fields
        self.assertEqual(fields["goal"], "Доделай уже наконец")
        self.assertEqual(fields["out"], "ack")
        self.assertEqual(fields["read"], "angry")
        self.assertEqual(fields["tone"], "calm,action_first")
        self.assertNotIn("quote", fields)
        self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)
        self.assertIsNone(PROF_CHECK_RE.search(result.text))
        self.assertNotIn("Блядь", result.text)

    def test_angry_text_include_quote_debug_field(self):
        result = transpile(self.ANGRY_TEXT, use_model=False, include_quote=True)
        fields = result.packet.fields
        self.assertIn("Б***", fields["quote"])
        self.assertIn("п***", fields["quote"])
        self.assertIsNone(PROF_CHECK_RE.search(fields["quote"]))
        self.assertIsNone(PROF_CHECK_RE.search(fields["goal"]))
        self.assertIsNone(PROF_CHECK_RE.search(result.text))
        self.assertNotIn("Блядь", result.text)
        self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)

    def test_angry_text_exact_default_packet(self):
        result = transpile(self.ANGRY_TEXT, use_model=False)
        self.assertEqual(
            result.text,
            '@H=1|f=u|t=hermes|id=t1|op=TASK|p=2|m=std|d=h>m|'
            'goal="Доделай уже наконец"|out=ack|read=angry|'
            'sig="prof,typo,burst"|tone="calm,action_first"|'
            'human="ang:87,irr:25,sat:0,frz:100,urg:43"\n',
        )
        self.assertNotIn("quote=", result.text)
        self.assertNotIn("Блядь", result.text)
        self.assertNotIn("пиздец", result.text.lower())
        self.assertIsNone(PROF_CHECK_RE.search(result.text))
        self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)

    def test_english_model_goal_rejected_on_russian_text(self):
        result = transpile(
            "сделай отчёт по продажам за неделю",
            meaning_fn=lambda t: {
                "goal": "finish the landing page",
                "out": "report",
            },
        )
        self.assertFalse(result.used_model)
        self.assertIsNone(result.raw_meanings)
        fields = result.packet.fields
        self.assertEqual(fields["goal"], "сделай отчёт по продажам за неделю")
        self.assertEqual(fields["out"], "ack")
        self.assertEqual(fields["read"], "neutral")
        for key in ("must", "no", "tone", "quote"):
            self.assertNotIn(key, fields)
        self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)

    def test_english_input_english_goal_sharing_content_word_accepted(self):
        result = transpile(
            "finish the landing page",
            meaning_fn=lambda t: {
                "goal": "finish landing page",
                "out": "summary",
                "read": "neutral",
            },
        )
        self.assertTrue(result.used_model)
        self.assertIsNotNone(result.raw_meanings)
        self.assertEqual(result.packet.fields["goal"], "finish landing page")
        self.assertEqual(result.packet.fields["out"], "summary")
        self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)

    def test_cyrillic_garbage_model_goal_rejected(self):
        result = transpile(
            "сделай отчёт по продажам за неделю",
            meaning_fn=lambda t: {
                "goal": "контроль",
                "out": "отчёт",
                "must": ["быстро"],
                "no": ["лениться"],
                "read": "neutral",
            },
        )
        self.assertFalse(result.used_model)
        self.assertIsNone(result.raw_meanings)
        self.assertEqual(
            result.packet.fields["goal"], "сделай отчёт по продажам за неделю"
        )
        self.assertEqual(result.packet.fields["out"], "ack")
        for key in ("must", "no", "quote"):
            self.assertNotIn(key, result.packet.fields)
        self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)

    def test_latin_punctuation_only_goal_rejected(self):
        for goal in ("...", "!!!", "—"):
            with self.subTest(goal=goal):
                result = transpile(
                    "сделай отчёт по продажам за неделю",
                    meaning_fn=lambda t, g=goal: {
                        "goal": g,
                        "out": "report",
                        "read": "neutral",
                    },
                )
                self.assertFalse(result.used_model)
                self.assertIsNone(result.raw_meanings)
                self.assertEqual(
                    result.packet.fields["goal"],
                    "сделай отчёт по продажам за неделю",
                )
                self.assertEqual(result.packet.fields["out"], "ack")
                self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)

    def test_goal_word_cap(self):
        text = "one two three four five six seven eight nine ten"
        accepted = transpile(
            text,
            meaning_fn=lambda t: {
                "goal": "one two three four five six seven eight nine ten",
                "out": "report",
            },
        )
        self.assertTrue(accepted.used_model)
        rejected = transpile(
            text,
            meaning_fn=lambda t: {
                "goal": "one two three four five six seven eight nine ten eleven",
                "out": "report",
            },
        )
        self.assertFalse(rejected.used_model)
        self.assertEqual(rejected.packet.fields["goal"], text)
        self.assertEqual(rejected.packet.fields["out"], "ack")

    def test_good_model_goal_sharing_content_word_accepted(self):
        result = transpile(
            "сделай отчёт по продажам за неделю",
            meaning_fn=lambda t: {
                "goal": "Сделай ОТЧЁТ за неделю",
                "out": "таблица",
                "read": "hurry",
            },
        )
        self.assertTrue(result.used_model)
        self.assertIsNotNone(result.raw_meanings)
        self.assertEqual(
            result.packet.fields["goal"], "Сделай ОТЧЁТ за неделю"
        )

    def test_good_model_goal_with_punctuation_and_case(self):
        result = transpile(
            "Привет! Доделай уже наконец.",
            meaning_fn=lambda t: {"goal": "«ДОДЕЛАЙ» задачу!", "out": "ack"},
        )
        self.assertTrue(result.used_model)
        self.assertEqual(result.packet.fields["goal"], "«ДОДЕЛАЙ» задачу!")

    def test_model_goal_echoing_profanity_is_masked(self):
        result = transpile(
            "пиздец всё сломалось, почини",
            meaning_fn=lambda t: {"goal": "пиздец почини сломалось", "out": "ack"},
        )
        self.assertTrue(result.used_model)
        goal = result.packet.fields["goal"]
        self.assertEqual(goal, "п*** почини сломалось")
        self.assertIsNone(PROF_CHECK_RE.search(goal))

    def test_fallback_all_profane_segments_uses_first_masked(self):
        result = transpile("Блядь!!! Пиздец!!! Хуйня!!!", use_model=False)
        goal = result.packet.fields["goal"]
        self.assertEqual(goal, "Б***")
        self.assertIsNone(PROF_CHECK_RE.search(goal))

    def test_fallback_single_profane_segment_masks_every_token(self):
        result = transpile("пиздец, блядь, хуйня", use_model=False)
        goal = result.packet.fields["goal"]
        self.assertEqual(goal, "п***, б***, х***")
        self.assertIsNone(PROF_CHECK_RE.search(goal))

    def test_fallback_strips_leading_interjections(self):
        cases = (
            ("Ну, сделай отчёт", "сделай отчёт"),
            ("А эх, доделай задачу", "доделай задачу"),
            ("Ааааааа!!! сделай отчёт", "сделай отчёт"),
            ("ыыы, сделай отчёт", "сделай отчёт"),
            ("Ой, сделай отчёт", "сделай отчёт"),
        )
        for text, expected in cases:
            with self.subTest(text=text):
                result = transpile(text, use_model=False)
                self.assertEqual(result.packet.fields["goal"], expected)
                self.assertTrue(parse_wire(result.text).ok)

    def test_fallback_prefers_first_non_profane_segment(self):
        result = transpile(
            "Блядь, ну что это за пиздец!!! Доделай уже наконец !!!!!!",
            use_model=False,
        )
        self.assertEqual(
            result.packet.fields["goal"], "Доделай уже наконец"
        )

    def test_fallback_goal_120_cap_at_word_boundary_after_profane_segment(self):
        text = "Блядь! " + " ".join(["слово"] * 50) + ". Потом"
        result = transpile(text, use_model=False)
        goal = result.packet.fields["goal"]
        self.assertLessEqual(len(goal), 120)
        self.assertEqual(goal, " ".join(["слово"] * 20))
        self.assertEqual(goal, goal.strip())

    def test_fallback_prefix_attached_profanity_masked_in_goal_and_quote(self):
        cases = (
            ("заебал, сделай отчёт", "з***, сделай отчёт", "заеб"),
            ("охуенно, сделай отчёт", "о***, сделай отчёт", "охуе"),
            ("нахуй не надо, сделай отчёт", "н*** не надо, сделай отчёт", "нахуй"),
            ("ахуеть, сделай отчёт", "а***, сделай отчёт", "ахуе"),
            ("сделай отчёт, ахуенно", "сделай отчёт, а***", "ахуе"),
            ("сделай отчёт, ахуел", "сделай отчёт, а***", "ахуе"),
        )
        for text, expected, raw_stem in cases:
            with self.subTest(text=text):
                result = transpile(text, use_model=False, include_quote=True)
                fields = result.packet.fields
                for field_name in ("goal", "quote"):
                    value = fields[field_name]
                    self.assertEqual(value, expected)
                    self.assertIn("***", value)
                    self.assertIsNone(PROF_CHECK_RE.search(value))
                    self.assertNotIn(raw_stem, value.lower())
                self.assertIsNone(PROF_CHECK_RE.search(result.text))
                parsed = parse_wire(result.text)
                self.assertTrue(parsed.ok, parsed.errors)


class TestReadToneAndQuoteDefaults(unittest.TestCase):
    """SPEC §10.2/§10.3: quote is debug-only, read/tone are always resolved."""

    def test_default_output_has_no_quote_line(self):
        result = transpile("сделай отчёт. подробно", use_model=False)
        self.assertNotIn("quote=", result.text)
        self.assertNotIn("quote", result.packet.fields)
        # analyze() still computes the masked quote for debug callers.
        self.assertIn("***", analyze("Блядь!!! сделай отчёт").quote)

    def test_default_output_has_no_raw_human_text_or_profanity(self):
        text = "Блядь ну что это за пиздец!!! Доделай уже наконец !!!!!!"
        result = transpile(text, use_model=False)
        self.assertNotIn("quote=", result.text)
        self.assertNotIn("Блядь", result.text)
        self.assertNotIn("пиздец", result.text.lower())
        self.assertIsNone(PROF_CHECK_RE.search(result.text))
        self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)

    def test_include_quote_emits_masked_quote(self):
        result = transpile("ты что, бля, сделал?", use_model=False, include_quote=True)
        self.assertEqual(result.packet.fields["quote"], "ты что, б***, сделал?")
        self.assertIn('quote="ты что, б***, сделал?"', result.text)
        self.assertIsNone(PROF_CHECK_RE.search(result.text))
        self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)

    def test_read_tone_fallback_neutral(self):
        result = transpile("ок", use_model=False)
        self.assertEqual(result.packet.fields["read"], "neutral")
        self.assertNotIn("tone", result.packet.fields)
        self.assertNotIn("tone=", result.text)

    def test_read_tone_fallback_praise(self):
        result = transpile("о, молодец, то что надо, спассибо", use_model=False)
        self.assertEqual(result.packet.fields["read"], "praise")
        self.assertEqual(result.packet.fields["tone"], "warm")
        self.assertIn("tone=warm", result.text)

    def test_read_tone_fallback_hurry(self):
        result = transpile("СРОЧНО!!! всё сломалось", use_model=False)
        self.assertEqual(result.packet.fields["read"], "hurry")
        self.assertEqual(result.packet.fields["tone"], "no_fluff,action_first")
        self.assertIn('tone="no_fluff,action_first"', result.text)

    def test_read_tone_fallback_angry(self):
        result = transpile("Блядь!!! сделай отчёт", use_model=False)
        self.assertEqual(result.packet.fields["read"], "angry")
        self.assertEqual(result.packet.fields["tone"], "calm,action_first")
        self.assertIn('tone="calm,action_first"', result.text)

    def test_model_valid_read_and_tone_preserved(self):
        result = transpile(
            "сделай отчёт",
            meaning_fn=lambda t: {
                "goal": "сделай отчёт",
                "out": "diff",
                "read": "sarcasm",
                "tone": "no_fluff,action_first",
            },
        )
        self.assertTrue(result.used_model)
        self.assertEqual(result.packet.fields["read"], "sarcasm")
        self.assertEqual(
            result.packet.fields["tone"], "no_fluff,action_first"
        )

    def test_model_valid_unclear_read_preserved_and_no_tone(self):
        result = transpile(
            "сделай отчёт",
            meaning_fn=lambda t: {
                "goal": "сделай отчёт",
                "out": "diff",
                "read": "unclear",
            },
        )
        self.assertTrue(result.used_model)
        self.assertEqual(result.packet.fields["read"], "unclear")
        self.assertNotIn("tone", result.packet.fields)

    def test_model_read_kept_and_tone_derived_when_missing(self):
        result = transpile(
            "Блядь ну что это за пиздец!!! Доделай уже наконец !!!!!!",
            meaning_fn=lambda t: {
                "goal": "Доделай уже наконец",
                "out": "ack",
                "read": "angry",
            },
        )
        self.assertTrue(result.used_model)
        self.assertEqual(result.packet.fields["read"], "angry")
        self.assertEqual(result.packet.fields["tone"], "calm,action_first")

    def test_invalid_model_read_derived_from_scales(self):
        result = transpile(
            "Блядь ну что это за пиздец!!! Доделай уже наконец !!!!!!",
            meaning_fn=lambda t: {
                "goal": "Доделай уже наконец",
                "out": "ack",
                "read": "smug",
            },
        )
        self.assertTrue(result.used_model)
        self.assertEqual(result.packet.fields["read"], "angry")
        self.assertEqual(result.packet.fields["tone"], "calm,action_first")

    def test_derived_tone_passes_parser_validation(self):
        for text in (
            "ок",
            "о, молодец, то что надо, спассибо",
            "СРОЧНО!!! всё сломалось",
            "Блядь!!! сделай отчёт",
        ):
            with self.subTest(text=text):
                result = transpile(text, use_model=False)
                self.assertTrue(bool(result.packet.fields["read"]))
                parsed = parse_wire(result.text)
                self.assertTrue(parsed.ok, parsed.errors)


class TestMeaningFieldSanitization(unittest.TestCase):
    """SPEC §10.2: every model-provided meaning field is sanitized."""

    ANGRY_TEXT = (
        "Блядь ну что это за пиздец!!! Доделай уже наконец !!!!!! "
        "Ааааааа!!!!! Блядь!!!!"
    )

    @staticmethod
    def _analysis(**scales):
        merged = {"ang": 0, "irr": 0, "sat": 0, "frz": 0, "urg": 0}
        merged.update(scales)
        return Analysis(scales=merged, signals=[], quote="", prof=False)

    def test_observed_angry_model_output_sanitized(self):
        meaning = {
            "goal": "доделай",
            "out": "наконец",
            "must": ["наконец"],
            "no": ["аааааа; блядь; блядь ну что это за пиздец!!!"],
            "read": "neutral",
            "tone": "angry",
        }
        result = transpile(self.ANGRY_TEXT, meaning_fn=lambda t: meaning)
        self.assertTrue(result.used_model)
        fields = result.packet.fields
        self.assertEqual(fields["goal"], "доделай")
        self.assertEqual(fields["out"], "наконец")
        self.assertEqual(fields["must"], "наконец")
        self.assertNotIn("no", fields)
        self.assertEqual(fields["read"], "angry")
        self.assertEqual(fields["tone"], "calm,action_first")
        for name, value in fields.items():
            with self.subTest(field=name):
                self.assertIsNone(PROF_CHECK_RE.search(str(value)))
                self.assertNotIn("блядь", str(value).lower())
                self.assertNotIn("пиздец", str(value).lower())
        self.assertNotIn("аааааа", fields.get("must", ""))
        self.assertNotIn("аааааа", fields.get("no", ""))
        self.assertIsNone(PROF_CHECK_RE.search(result.text))
        self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)

    def test_observed_hallucinated_out_with_digits_becomes_ack(self):
        result = transpile(
            "сделай отчёт по продажам за неделю",
            meaning_fn=lambda t: {
                "goal": "сделай отчёт",
                "out": (
                    "Вот отчет по продажам за неделю: - Всего продано: 10000 "
                    "- Средняя цена: 100 - Неделя продаж: 14 дней"
                ),
                "read": "neutral",
            },
        )
        self.assertTrue(result.used_model)
        self.assertEqual(result.packet.fields["out"], "ack")

    def test_observed_english_out_accepted_and_junk_items_dropped(self):
        result = transpile(
            "login button is broken",
            meaning_fn=lambda t: {
                "goal": "fix login button",
                "out": "login button is broken",
                "must": ["login button", "totally invented words"],
                "no": ["invented restriction"],
                "read": "neutral",
            },
        )
        self.assertTrue(result.used_model)
        fields = result.packet.fields
        self.assertEqual(fields["out"], "login button is broken")
        self.assertEqual(fields["must"], "login button")
        self.assertNotIn("no", fields)

    def test_profanity_masked_in_out_must_no(self):
        text = "сделай отчёт по продажам"
        self.assertEqual(_clean_out("fuck отчёт", text), "f*** отчёт")
        self.assertEqual(_clean_items(["shit отчёт"], text), ["s*** отчёт"])
        self.assertEqual(
            _clean_items(["fuck продажам"], text), ["f*** продажам"]
        )

    def test_model_profanity_masked_in_all_emitted_fields(self):
        result = transpile(
            "сделай отчёт по продажам",
            meaning_fn=lambda t: {
                "goal": "сделай отчёт",
                "out": "fuck отчёт готов",
                "must": ["shit отчёт"],
                "no": ["fuck продажам"],
                "read": "angry",
                "tone": "fuck,no_fluff",
            },
        )
        self.assertTrue(result.used_model)
        fields = result.packet.fields
        self.assertEqual(fields["out"], "f*** отчёт готов")
        self.assertEqual(fields["must"], "s*** отчёт")
        self.assertEqual(fields["no"], "f*** продажам")
        self.assertEqual(fields["tone"], "no_fluff")
        for name, value in fields.items():
            with self.subTest(field=name):
                self.assertIsNone(PROF_CHECK_RE.search(str(value)))
        self.assertIsNone(PROF_CHECK_RE.search(result.text))

    def test_profanity_masked_in_read_and_tone_before_validation(self):
        self.assertEqual(_clean_read("блядь"), "")
        self.assertEqual(_clean_read("angry"), "angry")
        self.assertEqual(_clean_tone("блядь,calm"), "calm")
        result = transpile(
            self.ANGRY_TEXT,
            meaning_fn=lambda t: {
                "goal": "доделай",
                "out": "наконец",
                "read": "блядь",
                "tone": "fuck",
            },
        )
        self.assertEqual(result.packet.fields["read"], "angry")
        self.assertEqual(result.packet.fields["tone"], "calm,action_first")
        self.assertIsNone(PROF_CHECK_RE.search(result.text))

    def test_out_must_no_capped_at_60_chars_at_word_boundary(self):
        text = "слово сделай"
        long_text = " ".join(["слово"] * 30)
        expected = " ".join(["слово"] * 10)
        out = _clean_out(long_text, text)
        self.assertEqual(out, expected)
        self.assertLessEqual(len(out), 60)
        for items in (
            _clean_items([long_text], text),
            _clean_items([long_text], text),
        ):
            self.assertEqual(items, [expected])
            self.assertLessEqual(len(items[0]), 60)
        self.assertEqual(long_text[len(out)], " ")
        result = transpile(
            text,
            meaning_fn=lambda t: {
                # Goal has no content word from long_text, so the truncated
                # out is not a goal copy; must/no stay grounded in text.
                "goal": "сделай отчёт",
                "out": long_text,
                "must": [long_text],
                "no": [long_text],
            },
        )
        fields = result.packet.fields
        for key in ("out", "must", "no"):
            self.assertEqual(fields[key], expected)
            self.assertLessEqual(len(fields[key]), 60)

    def test_must_no_grounded_and_capped_at_three_items(self):
        text = "сделай отчёт по продажам"
        self.assertEqual(
            _clean_items(
                ["отчёт один", "отчёт два", "отчёт три", "отчёт четыре"],
                text,
            ),
            ["отчёт один", "отчёт два", "отчёт три"],
        )
        self.assertEqual(_clean_items(["выдумка", "ещё выдумка"], text), [])
        self.assertEqual(
            _clean_items(["отчёт; выдумка; продажам"], text),
            ["отчёт", "продажам"],
        )
        result = transpile(
            text,
            meaning_fn=lambda t: {
                "goal": "сделай отчёт",
                "out": "ack",
                "must": ["выдумка", "нечто лишнее"],
                "no": ["выдумка"],
            },
        )
        self.assertTrue(result.used_model)
        self.assertNotIn("must", result.packet.fields)
        self.assertNotIn("no", result.packet.fields)

    def test_out_digit_check_against_input_digits(self):
        self.assertEqual(_clean_out("готово 42", "сделай отчёт"), "ack")
        self.assertEqual(
            _clean_out("готово 42", "сделай 42 отчёта"), "готово 42"
        )
        self.assertEqual(_clean_out("42 7", "сделай 42 отчёта"), "ack")
        self.assertEqual(_clean_out("готово 4", "сделай 4 и 2"), "готово 4")
        self.assertEqual(_clean_out("   ", "сделай отчёт"), "ack")
        result = transpile(
            "сделай 42 отчёта",
            meaning_fn=lambda t: {
                "goal": "сделай отчёт",
                "out": "готово 42",
                "read": "neutral",
            },
        )
        self.assertEqual(result.packet.fields["out"], "готово 42")
        result = transpile(
            "сделай 42 отчёта",
            meaning_fn=lambda t: {
                "goal": "сделай отчёт",
                "out": "готово 7",
                "read": "neutral",
            },
        )
        self.assertEqual(result.packet.fields["out"], "ack")

    def test_read_override_at_scale_thresholds(self):
        self.assertEqual(
            _resolve_read("neutral", self._analysis(ang=60)), "angry"
        )
        self.assertEqual(
            _resolve_read("unclear", self._analysis(ang=60)), "angry"
        )
        self.assertEqual(
            _resolve_read("neutral", self._analysis(ang=59)), "neutral"
        )
        self.assertEqual(
            _resolve_read("neutral", self._analysis(urg=60)), "hurry"
        )
        self.assertEqual(
            _resolve_read("neutral", self._analysis(sat=60)), "praise"
        )
        self.assertEqual(
            _resolve_read("neutral", self._analysis(sat=59)), "neutral"
        )
        prof = Analysis(
            scales={"ang": 10, "irr": 0, "sat": 0, "frz": 0, "urg": 0},
            signals=["prof"],
            quote="",
            prof=True,
        )
        self.assertEqual(_resolve_read("neutral", prof), "angry")
        self.assertEqual(_resolve_read("", self._analysis(urg=60)), "hurry")
        self.assertEqual(
            _resolve_read("smug", self._analysis(sat=60)), "praise"
        )
        self.assertEqual(
            _resolve_read("sarcasm", self._analysis(ang=100)), "sarcasm"
        )
        self.assertEqual(
            _resolve_read("praise", self._analysis(ang=100)), "praise"
        )
        self.assertEqual(_resolve_read("unclear", self._analysis()), "unclear")

    def test_read_override_through_transpile_and_resolve_tone(self):
        cases = (
            (
                "Блядь сделай отчёт",
                "сделай отчёт",
                "neutral",
                "angry",
                "calm,action_first",
            ),
            (
                "СРОЧНО!!! всё сломалось",
                "сломалось срочно",
                "neutral",
                "hurry",
                "no_fluff,action_first",
            ),
            (
                "о, молодец, то что надо, спассибо",
                "молодец спассибо",
                "neutral",
                "praise",
                "warm",
            ),
        )
        for text, goal, model_read, expected_read, expected_tone in cases:
            with self.subTest(text=text):
                result = transpile(
                    text,
                    meaning_fn=lambda t, g=goal, r=model_read: {
                        "goal": g,
                        "out": "ack",
                        "read": r,
                    },
                )
                self.assertEqual(result.packet.fields["read"], expected_read)
                self.assertEqual(result.packet.fields["tone"], expected_tone)
        analysis = self._analysis(ang=87)
        self.assertEqual(
            _resolve_read_tone("neutral", "", analysis),
            ("angry", "calm,action_first"),
        )
        self.assertEqual(
            _resolve_read_tone("neutral", "no_fluff", analysis),
            ("angry", "no_fluff"),
        )

    def test_tone_whitelist_filters_unknown_and_dedupes(self):
        self.assertEqual(
            _clean_tone("angry, no_fluff, calm, no_fluff, warm"),
            "no_fluff,calm,warm",
        )
        self.assertEqual(
            _clean_tone("HURRY, action_first, warm"),
            "hurry,action_first,warm",
        )
        self.assertEqual(_clean_tone("angry,dry,unknown"), "")
        self.assertEqual(_clean_tone("angry"), "")
        self.assertLessEqual(len(_clean_tone("warm," * 1000)), 60)
        result = transpile(
            "сделай отчёт",
            meaning_fn=lambda t: {
                "goal": "сделай отчёт",
                "out": "ack",
                "read": "hurry",
                "tone": "angry,calm,calm",
            },
        )
        self.assertEqual(result.packet.fields["tone"], "calm")
        result = transpile(
            "сделай отчёт",
            meaning_fn=lambda t: {
                "goal": "сделай отчёт",
                "out": "ack",
                "read": "hurry",
                "tone": "angry",
            },
        )
        self.assertEqual(result.packet.fields["read"], "hurry")
        self.assertEqual(
            result.packet.fields["tone"], "no_fluff,action_first"
        )

    def test_meaning_from_model_read_override_uses_analysis(self):
        inner = {
            "goal": "доделай",
            "out": "наконец",
            "read": "neutral",
            "tone": "angry",
        }
        with mock.patch(
            "urllib.request.urlopen", return_value=chat_response(inner)
        ):
            meaning = meaning_from_model(self.ANGRY_TEXT)
        self.assertEqual(meaning.read, "angry")
        self.assertEqual(meaning.goal, "доделай")
        self.assertEqual(meaning.out, "наконец")
        self.assertEqual(meaning.tone, "")


class TestOutGuardAndWordBoundary(unittest.TestCase):
    """0.5B weakness: out copies of goal become ack; truncation keeps words."""

    def test_live_observed_mid_phrase_out_copy_becomes_ack(self):
        raw = (
            "Продолжай, доделай весь роадиап, не останавливаться "
            "не спрашивай больше разрешения"
        )
        out = "продолжай, доделай весь роадиап, не останавливаться не"
        result = transpile(
            raw,
            meaning_fn=lambda t: {
                "goal": raw,
                "out": out,
                "read": "neutral",
            },
        )
        self.assertTrue(result.used_model)
        fields = result.packet.fields
        self.assertEqual(fields["goal"], raw)
        self.assertEqual(fields["out"], "ack")
        self.assertNotEqual(fields["out"], fields["goal"])
        self.assertIsNone(PROF_CHECK_RE.search(result.text))
        self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)

    def test_out_exact_or_normalized_goal_copy_becomes_ack(self):
        raw = "сделай отчёт по продажам"
        for out in (
            "сделай отчёт по продажам",
            "СДЕЛАЙ, ОТЧЁТ по продажам!",
            "сделай   отчёт — по продажам",
        ):
            with self.subTest(out=out):
                result = transpile(
                    raw, meaning_fn=lambda t, o=out: {"goal": raw, "out": o}
                )
                self.assertTrue(result.used_model)
                self.assertEqual(result.packet.fields["out"], "ack")
        self.assertEqual(_clean_out("сделай отчёт по продажам", raw, raw), "ack")
        result = transpile(
            "Доделай задачу",
            meaning_fn=lambda t: {
                "goal": "«ДОДЕЛАЙ» задачу!",
                "out": "доделай задачу",
            },
        )
        self.assertEqual(result.packet.fields["out"], "ack")

    def test_out_reusing_goal_content_words_becomes_ack_own_word_stays(self):
        text = "сделай отчёт по продажам"
        goal = "сделай отчёт по продажам"
        self.assertEqual(_clean_out("сделай отчёт", text, goal), "ack")
        self.assertEqual(_clean_out("отчёт продажам", text, goal), "ack")
        self.assertEqual(
            _clean_out("сделай отчёт файлом", text, goal),
            "сделай отчёт файлом",
        )
        self.assertEqual(
            _clean_out("fuck отчёт", text, goal), "ack"
        )
        result = transpile(
            text,
            meaning_fn=lambda t: {"goal": goal, "out": "сделай отчёт"},
        )
        self.assertEqual(result.packet.fields["out"], "ack")
        result = transpile(
            text,
            meaning_fn=lambda t: {"goal": goal, "out": "сделай отчёт файлом"},
        )
        self.assertEqual(result.packet.fields["out"], "сделай отчёт файлом")

    def test_out_goal_without_content_words_is_conservative(self):
        self.assertEqual(_clean_out("ок", "ок", "ок"), "ack")
        self.assertEqual(_clean_out("да", "ок и да", "ок"), "да")

    def test_long_out_truncates_at_word_boundary_without_broken_words(self):
        words = [
            "aaaa", "bbbb", "cccc", "dddd", "eeee", "ffff", "gggg",
            "hhhh", "iiii", "jjjj", "kkkk", "llll", "mmmm",
        ]
        long_text = " ".join(words)
        expected = " ".join(words[:12])
        out = _clean_out(long_text, "сделай отчёт", "сделай отчёт")
        self.assertEqual(out, expected)
        self.assertLessEqual(len(out), 60)
        self.assertEqual(long_text[len(out)], " ")
        for word in out.split():
            self.assertIn(word, words)
        result = transpile(
            "сделай отчёт",
            meaning_fn=lambda t: {"goal": "сделай отчёт", "out": long_text},
        )
        fields = result.packet.fields
        self.assertEqual(fields["out"], expected)
        self.assertLessEqual(len(fields["out"]), 60)
        self.assertEqual(long_text[len(fields["out"])], " ")

    def test_oversized_single_token_is_dropped_not_broken(self):
        token = "а" * 70
        self.assertEqual(_clean_out(token, token, "сделай отчёт"), "ack")
        self.assertEqual(_clean_items([token], token, goal="другое"), [])

    def test_must_no_item_equal_to_goal_is_dropped(self):
        text = "доделай задачу"
        self.assertEqual(
            _clean_items(["доделай"], text, goal="доделай"), []
        )
        self.assertEqual(
            _clean_items(["ДОДЕЛАЙ!"], text, goal="доделай"), []
        )
        self.assertEqual(
            _clean_items(["доделай задачу"], text, goal="доделай"),
            ["доделай задачу"],
        )
        result = transpile(
            text,
            meaning_fn=lambda t: {
                "goal": "доделай",
                "out": "ack",
                "must": ["доделай"],
                "no": ["доделай"],
            },
        )
        self.assertTrue(result.used_model)
        fields = result.packet.fields
        self.assertEqual(fields["goal"], "доделай")
        self.assertNotIn("must", fields)
        self.assertNotIn("no", fields)


class TestOllamaLive(unittest.TestCase):
    """TZ §8 case 9: live ollama test, skipped when unavailable."""

    HOST = "http://127.0.0.1:11434"

    def test_live_ollama_transpile(self):
        try:
            with urllib.request.urlopen(self.HOST + "/api/tags", timeout=2) as resp:
                status = getattr(resp, "status", 200)
        except Exception:
            self.skipTest("ollama not available")
        if status != 200:
            self.skipTest("ollama not available")

        result = transpile("сделай отчёт по продажам за неделю")
        self.assertTrue(result.used_model)
        self.assertTrue(parse_wire(result.text).ok, parse_wire(result.text).errors)
        self.assertTrue(result.packet.fields.get("goal"))


if __name__ == "__main__":
    unittest.main()
