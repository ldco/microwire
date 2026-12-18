"""Tests for the Hermes harness adapter (microwire/harness.py)."""

from __future__ import annotations

import re
import unittest
from unittest import mock

from microwire.harness import (
    TEST_PREFIXES,
    incoming,
    is_test_message,
    packet_to_agent_prompt,
    strip_prefix,
)
from microwire.types import WireHeader, WirePacket

CYR_RE = re.compile(r"[А-Яа-яЁё]")


class TestTestPrefixes(unittest.TestCase):
    def test_prefixes_constant(self):
        self.assertEqual(TEST_PREFIXES, ("#мв", "#mw"))

    def test_is_test_message_accepts_both_prefixes_and_case_variants(self):
        messages = [
            "#мв сделай отчёт",
            " #мв сделай отчёт",
            "#МВ сделай отчёт",
            "  #Мв   текст",
            "#mw do the report",
            "#MW do the report",
            "#Mw do the report",
            "#mw ",
            "#mw",
            "#мв",
        ]
        for message in messages:
            with self.subTest(message=message):
                self.assertTrue(is_test_message(message))

    def test_is_test_message_rejects_non_prefixed_text(self):
        for message in (
            "",
            "   ",
            "привет #мв",
            "обычный текст",
            "#mv do the report",
            "#мвх привет",
            "# mw hi",
            None,
            123,
        ):
            with self.subTest(message=message):
                self.assertFalse(is_test_message(message))

    def test_strip_prefix_removes_prefix_and_whitespace(self):
        self.assertEqual(strip_prefix("#мв сделай отчёт"), "сделай отчёт")
        self.assertEqual(strip_prefix("  #мв   сделай отчёт  "), "сделай отчёт")
        self.assertEqual(strip_prefix(" #mw   hello world "), "hello world")
        self.assertEqual(strip_prefix("#МВ   Привет"), "Привет")
        self.assertEqual(strip_prefix("без префикса"), "без префикса")
        self.assertEqual(strip_prefix("  без префикса  "), "без префикса")


class TestIncoming(unittest.TestCase):
    def test_non_test_message_returns_none(self):
        self.assertIsNone(incoming("сделай отчёт"))
        self.assertIsNone(incoming("привет #мв"))
        self.assertIsNone(incoming(""))

    def test_incoming_returns_h2m_packet_with_cyrillic_goal(self):
        packet = incoming(" #мв сделай отчёт")
        self.assertIsInstance(packet, WirePacket)
        assert packet is not None
        self.assertEqual(packet.header.dir_mode, "h>m")
        self.assertEqual(packet.header.from_, "u")
        self.assertEqual(packet.header.to, "hermes")
        self.assertEqual(packet.header.op, "TASK")
        goal = packet.fields.get("goal", "")
        self.assertTrue(goal.strip(), packet.fields)
        self.assertRegex(goal, CYR_RE)
        self.assertIn("отчёт", goal.lower())
        self.assertEqual(packet.fields.get("out"), "ack")
        self.assertIn("read", packet.fields)

    def test_incoming_default_is_offline(self):
        with mock.patch(
            "urllib.request.urlopen",
            side_effect=AssertionError("network must not be used"),
        ):
            packet = incoming("#mw fix the report")
        self.assertIsInstance(packet, WirePacket)
        assert packet is not None
        self.assertEqual(packet.header.dir_mode, "h>m")
        self.assertTrue(packet.fields.get("goal", "").strip())

    def test_incoming_uses_meaning_fn_hook(self):
        calls = []

        def meaning(text):
            calls.append(text)
            return {
                "goal": "сделай отчёт",
                "out": "report",
                "must": ["отчёт срочно"],
                "no": [],
                "read": "hurry",
                "tone": "ang:0,irr:0,sat:0,frz:0,urg:80",
            }

        with mock.patch(
            "urllib.request.urlopen",
            side_effect=AssertionError("network must not be used"),
        ):
            packet = incoming("#мв сделай отчёт", meaning_fn=meaning)
        self.assertIsInstance(packet, WirePacket)
        assert packet is not None
        self.assertEqual(calls, ["сделай отчёт"])
        self.assertEqual(packet.fields.get("goal"), "сделай отчёт")
        self.assertEqual(packet.fields.get("out"), "report")
        self.assertEqual(packet.fields.get("must"), "отчёт срочно")
        self.assertEqual(packet.fields.get("read"), "hurry")
        self.assertNotIn("tone", packet.fields)

    def test_incoming_respects_src_and_dst(self):
        packet = incoming("#mw fix the report", src="u", dst="agent:hermes")
        assert packet is not None
        self.assertEqual(packet.header.from_, "u")
        self.assertEqual(packet.header.to, "agent:hermes")


class TestAgentPrompt(unittest.TestCase):
    def test_packet_to_agent_prompt_contains_goal_and_humanized(self):
        packet = incoming("#мв сделай отчёт")
        assert packet is not None
        prompt = packet_to_agent_prompt(packet)
        self.assertIn("goal", prompt)
        self.assertIn(packet.fields["goal"], prompt)
        self.assertIn("Microwire TASK", prompt)
        self.assertIn("#t1", prompt)
        self.assertIn("h>m", prompt)

    def test_packet_to_agent_prompt_contains_goal_literal_without_goal_field(self):
        packet = WirePacket(
            header=WireHeader(
                from_="sub", to="orch", task_id="t2", op="OK", priority=2, mode="min"
            ),
            fields={"sum": "2 errors, 1 warn"},
        )
        prompt = packet_to_agent_prompt(packet)
        self.assertIn("goal", prompt)
        self.assertIn("Готово #t2", prompt)


if __name__ == "__main__":
    unittest.main()
