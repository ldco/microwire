"""Tests for the AgentProfile card packet (SPEC.md §11)."""

from __future__ import annotations

import unittest
from pathlib import Path

from microwire import (
    AgentProfile,
    parse,
    profile_from_packet,
    profile_to_packet,
    serialize,
)
from microwire.types import KNOWN_KEYS

ROOT = Path(__file__).resolve().parent.parent


def strip_eol(text: str) -> str:
    if text.endswith("\r\n"):
        return text[:-2]
    if text.endswith("\n") or text.endswith("\r"):
        return text[:-1]
    return text


class TestAgentProfileCard(unittest.TestCase):
    def test_card_keys_are_known(self):
        for key in ("agent", "tier", "tables"):
            self.assertIn(key, KNOWN_KEYS)

    def test_profile_to_packet_shape(self):
        profile = AgentProfile(
            id="ext:legal", tier="unknown", max_safe_tokens=120, supports_tables=False
        )
        packet = profile_to_packet(profile)
        self.assertEqual(packet.header.op, "SYNC")
        self.assertEqual(packet.header.task_id, "card")
        self.assertEqual(packet.header.priority, 3)
        self.assertEqual(packet.header.mode, "min")
        self.assertEqual(packet.header.from_, "agent:ext:legal")
        self.assertEqual(packet.header.to, "orch")
        self.assertEqual(
            packet.fields,
            {
                "sum": "AgentProfile ext:legal",
                "agent": "ext:legal",
                "tier": "unknown",
                "max": "120 tok",
                "tables": "no",
            },
        )

    def test_sender_override(self):
        profile = AgentProfile(id="sub:auth", tier="weak")
        packet = profile_to_packet(profile, sender="orch", to="p:b")
        self.assertEqual(packet.header.from_, "orch")
        self.assertEqual(packet.header.to, "p:b")

    def test_round_trip_direct(self):
        profile = AgentProfile(
            id="sub:auth", tier="weak", max_safe_tokens=80, supports_tables=False
        )
        packet = profile_to_packet(profile)
        self.assertEqual(profile_from_packet(packet), profile)

    def test_round_trip_through_wire(self):
        profiles = [
            AgentProfile(id="sub:auth", tier="strong", max_safe_tokens=200, supports_tables=True),
            AgentProfile(id="ext:legal", tier="unknown", max_safe_tokens=120, supports_tables=False),
            AgentProfile(id="local:qwen", tier="weak", max_safe_tokens=60, supports_tables=False),
        ]
        for profile in profiles:
            with self.subTest(profile=profile):
                packet = profile_to_packet(profile)
                rendered = serialize(packet)
                result = parse(strip_eol(rendered))
                self.assertTrue(result.ok, result.errors)
                assert result.packet is not None
                self.assertFalse(result.used_fallback)
                self.assertEqual(profile_from_packet(result.packet), profile)

    def test_card_parses_as_valid_packet(self):
        packet = profile_to_packet(AgentProfile(id="sub:auth", tier="weak", max_safe_tokens=90))
        result = parse(strip_eol(serialize(packet)))
        self.assertTrue(result.ok, result.errors)
        assert result.packet is not None
        self.assertFalse(any(w.startswith("W_UNKNOWN:") for w in result.warnings), result.warnings)

    def test_missing_fields_fall_back_to_defaults(self):
        from microwire import WireHeader, WirePacket

        packet = WirePacket(
            header=WireHeader(op="SYNC", task_id="card"),
            fields={"sum": "AgentProfile x"},
        )
        profile = profile_from_packet(packet)
        self.assertEqual(profile, AgentProfile())


if __name__ == "__main__":
    unittest.main()
