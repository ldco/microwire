"""Conformance tests for MW v1.3.0: tone=/lang= in h>m, m>m and m>h."""

from __future__ import annotations

import unittest

from microwire import (
    E_PARSE,
    E_SCHEMA,
    KNOWN_KEYS,
    SPEC_VERSION,
    parse,
    serialize,
)
from microwire.harness import packet_to_agent_prompt
from microwire.types import CANONICAL_FIELD_ORDER


def hdr(op: str = "TASK", direction: str = "m>m", **overrides: str) -> str:
    fields = {
        "f": "orch",
        "t": "sub:a",
        "id": "t1",
        "op": op,
        "p": "2",
        "m": "std",
        "d": direction,
    }
    fields.update(overrides)
    return "@H=1|" + "|".join("{0}={1}".format(k, v) for k, v in fields.items())


def assert_ok(test: unittest.TestCase, text: str):
    result = parse(text)
    test.assertTrue(result.ok, result.errors)
    assert result.packet is not None
    return result.packet


def assert_error(test: unittest.TestCase, text: str, code: str):
    result = parse(text)
    test.assertFalse(result.ok, (code, result.errors))
    test.assertTrue(
        any(issue.startswith(code + ":") for issue in result.errors),
        (code, result.errors),
    )
    test.assertIsNotNone(result.err_packet)
    test.assertEqual(result.err_packet.header.op, "ERR")
    test.assertEqual(result.err_packet.fields.get("err"), code)
    return result


REPLY_OK = r'@H=1|f=<t>|t=<f>|id=<id>|op=OK|p=<p>|m=min|d=m>m'
REPLY_ERR = (
    r'@H=1|f=<t>|t=<f>|id=<id>|op=ERR|p=<p>|m=min|d=m>m|'
    r'err=<CODE>|msg=\"<MSG>\"'
)


class TestV130Reply(unittest.TestCase):
    def test_reply_fields_parse_without_unknown_and_keep_canonical_order(self):
        for direction in ("h>m", "m>m", "m>h"):
            with self.subTest(direction=direction):
                result = parse(
                    hdr(direction=direction)
                    + '|goal=g|out=mw_line:OK|ERR|reply_err="'
                    + REPLY_ERR
                    + '"|reply_ok="'
                    + REPLY_OK
                    + '"'
                )
                self.assertTrue(result.ok, result.errors)
                self.assertEqual(result.errors, [])
                self.assertFalse(
                    any(issue.startswith("W_UNKNOWN:") for issue in result.warnings),
                    result.warnings,
                )
                assert result.packet is not None
                self.assertEqual(
                    result.packet.fields["reply_ok"],
                    REPLY_OK.replace('\\"', '"'),
                )
                self.assertEqual(
                    result.packet.fields["reply_err"],
                    REPLY_ERR.replace('\\"', '"'),
                )
                formatted = serialize(result.packet)
                self.assertIn('|reply_ok="' + REPLY_OK + '"', formatted)
                self.assertIn('|reply_err="' + REPLY_ERR + '"', formatted)
                self.assertGreater(
                    formatted.index("|reply_ok="), formatted.index("|out=")
                )
                self.assertGreater(
                    formatted.index("|reply_err="), formatted.index("|reply_ok=")
                )
                self.assertIn("reply_ok", KNOWN_KEYS)
                self.assertIn("reply_err", KNOWN_KEYS)
                order = list(CANONICAL_FIELD_ORDER)
                self.assertEqual(order.index("reply_ok"), order.index("out") + 1)
                self.assertEqual(order.index("reply_err"), order.index("reply_ok") + 1)
                self.assertNotIn("reply", order)
                self.assertNotIn("reply", KNOWN_KEYS)

    def test_reply_unclosed_quote_is_e_parse(self):
        for field in ("reply_ok", "reply_err"):
            with self.subTest(field=field):
                assert_error(
                    self,
                    hdr() + '|goal=g|out=mw_line:OK|ERR|' + field + '="OK:@H=1|f=<t>',
                    "E_PARSE",
                )

class TestV130Rules(unittest.TestCase):
    RULES = "newline -> E_PARSE; foo -> E_SCHEMA"

    def test_rules_parses_without_unknown_and_keeps_canonical_order(self):
        result = parse(
            hdr()
            + '|goal=g|out=mw_line:OK|ERR'
            + '|reply_ok="' + REPLY_OK + '"'
            + '|reply_err="' + REPLY_ERR + '"'
            + '|rules="' + self.RULES + '"'
        )
        self.assertTrue(result.ok, result.errors)
        self.assertEqual(result.errors, [])
        self.assertFalse(
            any(issue.startswith("W_UNKNOWN:") for issue in result.warnings),
            result.warnings,
        )
        assert result.packet is not None
        self.assertEqual(result.packet.fields["rules"], self.RULES)
        formatted = serialize(result.packet)
        self.assertIn('|rules="' + self.RULES + '"', formatted)
        self.assertGreater(
            formatted.index("|rules="), formatted.index("|reply_err=")
        )
        self.assertIn("rules", KNOWN_KEYS)
        self.assertIn("rules", CANONICAL_FIELD_ORDER)
        order = list(CANONICAL_FIELD_ORDER)
        self.assertEqual(
            order.index("rules"), order.index("reply_err") + 1
        )

    def test_rules_unclosed_quote_is_e_parse(self):
        assert_error(
            self,
            hdr() + '|goal=g|out=mw_line:OK|ERR|rules="newline -> E_PARSE',
            "E_PARSE",
        )


class TestV131ToneLang(unittest.TestCase):
    def test_tone_and_lang_valid_in_all_directions(self):
        tone = "ang:0,irr:0,sat:60,frz:0,urg:80"
        for direction in ("h>m", "m>m", "m>h"):
            with self.subTest(direction=direction):
                packet = assert_ok(
                    self,
                    hdr(direction=direction)
                    + "|goal=g|tone="
                    + tone
                    + "|lang=ru",
                )
                self.assertEqual(packet.fields["tone"], tone)
                self.assertEqual(packet.fields["lang"], "ru")

    def test_quoted_numeric_tone_parses(self):
        tone = "ang:0,irr:0,sat:60,frz:0,urg:80"
        packet = assert_ok(
            self,
            hdr(direction="h>m") + '|goal=g|tone="' + tone + '"',
        )
        self.assertEqual(packet.fields["tone"], tone)

    def test_lang_invalid_values_are_e_schema(self):
        for value in ("RU", "r", "ruRU", "r1", "ru_RU", "ru ", "en-US"):
            with self.subTest(value=value):
                assert_error(
                    self,
                    hdr() + "|goal=g|lang=" + value.replace(" ", "%20"),
                    E_SCHEMA,
                )
        # An empty value is also invalid.
        assert_error(self, hdr() + "|goal=g|lang=", E_SCHEMA)

    def test_tone_invalid_values_are_e_schema(self):
        cases = [
            "tone=",
            "tone=calm",
            "tone=ang:101",
            "tone=ang:-1",
            "tone=ang",
            "tone=ang:5,ang:6",
            "tone=ANG:5",
            'tone="ang: 5"',
            "tone=ang:5,",
        ]
        for suffix in cases:
            with self.subTest(suffix=suffix):
                assert_error(self, hdr() + "|goal=g|" + suffix, E_SCHEMA)

    def test_all_tone_axes_allowed(self):
        tone = "ang:10,irr:20,sat:30,frz:40,urg:50"
        packet = assert_ok(
            self,
            hdr(direction="m>h") + "|goal=g|tone=" + tone,
        )
        self.assertEqual(packet.fields["tone"], tone)

    def test_quote_read_sig_still_h_only(self):
        for key, value in (
            ("quote", "q"),
            ("read", "neutral"),
            ("sig", "typo,warm"),
        ):
            for direction in ("m>m", "m>h"):
                with self.subTest(key=key, direction=direction):
                    assert_error(
                        self,
                        hdr(direction=direction) + "|goal=g|{0}={1}".format(key, value),
                        E_SCHEMA,
                    )
        # h>m keeps accepting them.
        packet = assert_ok(
            self,
            hdr(direction="h>m")
            + '|goal=g|quote="q"|read=neutral|sig="typo,warm"',
        )
        self.assertEqual(packet.fields["read"], "neutral")

    def test_canonical_order_places_tone_and_lang(self):
        tone = "ang:0,irr:0,sat:60,frz:0,urg:80"
        text = hdr() + "|lang=ru|tone=" + tone + "|goal=g"
        packet = assert_ok(self, text)
        formatted = serialize(packet)
        self.assertIn('|tone="' + tone + '"|lang=ru', formatted)
        order = list(CANONICAL_FIELD_ORDER)
        self.assertIn("lang", order)
        self.assertEqual(order.index("lang"), order.index("tone") + 1)
        self.assertIn("lang", KNOWN_KEYS)
        self.assertEqual(SPEC_VERSION, "1.3.0")

    def test_packet_to_agent_prompt_contains_tone_and_lang_hints(self):
        tone = "ang:0,irr:0,sat:60,frz:0,urg:80"
        packet = assert_ok(
            self,
            hdr(direction="m>h")
            + "|goal=g|tone="
            + tone
            + "|lang=ru",
        )
        prompt = packet_to_agent_prompt(packet)
        self.assertIn(
            "tone: {0} — match this tone in the answer".format(tone),
            prompt,
        )
        self.assertIn("answer language: ru", prompt)

    def test_packet_to_agent_prompt_without_fields_unchanged(self):
        packet = assert_ok(self, hdr() + "|goal=g")
        prompt = packet_to_agent_prompt(packet)
        self.assertNotIn("tone:", prompt)
        self.assertNotIn("answer language:", prompt)

    def test_spec_ver_131_ok_and_121_still_ok(self):
        assert_ok(self, hdr() + "|spec_ver=1.3.0|goal=g")
        assert_ok(self, hdr() + "|spec_ver=1.2.1|goal=g")
        assert_error(self, hdr() + "|spec_ver=1.0.0|goal=g", E_SCHEMA)


class TestV130AsciiWire(unittest.TestCase):
    def test_non_ascii_in_machine_packet_is_e_parse(self):
        result = assert_error(
            self,
            hdr() + '|goal="проверить отчёт"',
            E_PARSE,
        )
        self.assertTrue(
            any(
                "non-ASCII character U+" in issue
                and "wire is ASCII-only" in issue
                for issue in result.errors
            ),
            result.errors,
        )

    def test_non_ascii_in_human_input_text_fields_is_allowed(self):
        packet = assert_ok(
            self,
            hdr(direction="h>m")
            + '|goal="сделай отчёт"|quote="о, молодец, то что надо"',
        )
        self.assertEqual(packet.fields["goal"], "сделай отчёт")
        self.assertEqual(packet.fields["quote"], "о, молодец, то что надо")


if __name__ == "__main__":
    unittest.main()
