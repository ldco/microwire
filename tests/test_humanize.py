"""Tests for the m>h humanizer and the m2h/untranspile CLI (microwire/humanize.py)."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from microwire import (
    WireHeader,
    WirePacket,
    humanize,
    parse,
    transpile,
)

ROOT = Path(__file__).resolve().parent.parent


def strip_eol(text: str) -> str:
    if text.endswith("\r\n"):
        return text[:-2]
    if text.endswith("\n") or text.endswith("\r"):
        return text[:-1]
    return text


def run_cli(*args: str, input_text=None):
    return subprocess.run(
        [sys.executable, "-m", "microwire", *args],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        input=input_text,
    )


class TestHumanize(unittest.TestCase):
    def test_task_example_contains_goal_and_out(self):
        result = parse(strip_eol((ROOT / "examples" / "TASK.mw").read_text(encoding="utf-8")))
        self.assertTrue(result.ok, result.errors)
        assert result.packet is not None
        text = humanize(result.packet)
        self.assertIn("fix token exp validation", text)
        self.assertIn("diff + 1line root", text)
        self.assertIn("Задача #t14.1", text)
        self.assertIn("Задача #t14.1 от orch к sub:auth, приоритет 1, режим min:", text)

    def test_angry_h2m_packet_renders_goal_and_angry_hint(self):
        raw = (
            "Блядь ну что это за пиздец!!! Доделай уже наконец !!!!!! "
            "Ааааааа!!!!! Блядь!!!!"
        )
        result = transpile(
            raw,
            sender="u",
            receiver="hermes",
            task_id="t3",
            op="TASK",
            priority=2,
            mode="std",
            use_model=False,
        )
        self.assertFalse(result.used_model)
        humanized = humanize(result.packet)
        self.assertIn("Доделай уже наконец", humanized)
        self.assertIn("злой", humanized)
        # The transpiler does not generate tone=; only read: is rendered.
        self.assertNotIn("ответ:", humanized)
        self.assertEqual("(тон: злой) Доделай уже наконец", humanized)

    def test_empty_packet_renders_header_line_only(self):
        packet = WirePacket(
            header=WireHeader(
                from_="orch",
                to="sub:auth",
                task_id="t14.1",
                op="TASK",
                priority=1,
                mode="min",
            )
        )
        text = humanize(packet)
        self.assertEqual(
            text, "Задача #t14.1 от orch к sub:auth, приоритет 1, режим min"
        )
        self.assertFalse(text.endswith(":"))
        self.assertFalse(text.endswith(";"))
        self.assertFalse(text.endswith(" "))
        self.assertNotIn("\n", text)

    def test_empty_h2m_packet_falls_back_to_header_line(self):
        packet = WirePacket(
            header=WireHeader(
                from_="u",
                to="hermes",
                task_id="t5",
                op="TASK",
                priority=2,
                mode="std",
                dir_mode="h>m",
            )
        )
        text = humanize(packet)
        self.assertEqual(
            text, "Задача #t5 от u к hermes, приоритет 2, режим std"
        )

    def test_no_russian_profanity_leaks(self):
        raw = (
            "Блядь ну что это за пиздец!!! Доделай уже наконец !!!!!! "
            "Ааааааа!!!!! Блядь!!!!"
        )
        result = transpile(raw, use_model=False, include_quote=True)
        humanized = humanize(result.packet)
        lowered = humanized.lower()
        for profane in ("пиздец", "блядь", "бля", "пизд"):
            self.assertNotIn(profane, lowered)
        self.assertIn("Доделай уже наконец", humanized)

    def test_h2m_read_and_tone_mappings(self):
        cases = {
            "angry": "злой",
            "praise": "похвала",
            "hurry": "спешка",
            "neutral": "нейтрально",
            "sarcasm": "сарказм",
            "unclear": "неясно",
        }
        for read, expected in cases.items():
            with self.subTest(read=read):
                packet = WirePacket(
                    header=WireHeader(
                        from_="u",
                        to="hermes",
                        task_id="t1",
                        op="TASK",
                        dir_mode="h>m",
                    ),
                    fields={"goal": "сделай отчёт", "read": read},
                )
                text = humanize(packet)
                self.assertIn(expected, text)
                self.assertIn("сделай отчёт", text)

        packet = WirePacket(
            header=WireHeader(
                from_="u", to="hermes", task_id="t1", op="TASK", dir_mode="h>m"
            ),
            fields={
                "goal": "сделай отчёт",
                "tone": "ang:0,irr:0,sat:60,frz:0,urg:20",
            },
        )
        text = humanize(packet)
        self.assertIn("удовлетворение 60, срочность 20", text)
        self.assertEqual(
            "(ответ: удовлетворение 60, срочность 20) сделай отчёт", text
        )
        for token in ("злость", "раздражение", "хаос/опечатки/спешка"):
            self.assertNotIn(token, text)

        for bad in (
            "",
            "calm",
            "ang:101",
            "ang:-1",
            "ang",
            "ang:5,ang:6",
            "ANG:5",
            "ang: 5",
            "ang:5,",
        ):
            with self.subTest(tone=bad):
                packet = WirePacket(
                    header=WireHeader(
                        from_="u",
                        to="hermes",
                        task_id="t1",
                        op="TASK",
                        dir_mode="h>m",
                    ),
                    fields={"goal": "сделай отчёт", "tone": bad},
                )
                text = humanize(packet)
                self.assertNotIn("ответ:", text)
                self.assertEqual(text, "сделай отчёт")

    def test_generic_packet_includes_must_and_table(self):
        result = parse(strip_eol((ROOT / "examples" / "OK.mw").read_text(encoding="utf-8")))
        self.assertTrue(result.ok, result.errors)
        assert result.packet is not None
        text = humanize(result.packet)
        self.assertIn("Готово #t15 от sub:lint к orch", text)
        self.assertIn("2 errors, 1 warn", text)
        self.assertIn("@art:lint_report_42", text)
        self.assertIn("@tbl lint: f,l,sev,msg", text)
        self.assertIn("a.ts,12,E,unused_var", text)
        self.assertIn("b.ts,88,E,null_deref", text)
        self.assertIn("c.ts,4,W,any_type", text)

    def test_generic_packet_must_no_ask_err_and_missing_fields(self):
        packet = WirePacket(
            header=WireHeader(
                from_="orch",
                to="sub:auth",
                task_id="t1",
                op="TASK",
                priority=1,
                mode="min",
            ),
            fields={
                "goal": "fix token exp validation",
                "out": "diff + 1line root",
                "must": "run tests; lint",
                "no": "full rewrite",
            },
        )
        text = humanize(packet)
        self.assertIn("должно: run tests; lint", text)
        self.assertIn("нельзя: full rewrite", text)
        self.assertNotIn("вход:", text)
        self.assertNotIn("вопрос:", text)

        need = WirePacket(
            header=WireHeader(
                from_="sub:auth", to="orch", task_id="t14.1", op="NEED",
                priority=1, mode="min",
            ),
            fields={
                "sum": "exp check ok; bug in clock skew config",
                "ref": "@env:JWT_SKEW_SEC",
                "ask": "allow 60s skew or fix server ntp?",
            },
        )
        need_text = humanize(need)
        self.assertIn("Нужно #t14.1 от sub:auth к orch", need_text)
        self.assertIn("exp check ok; bug in clock skew config", need_text)
        self.assertIn("вопрос:", need_text)
        self.assertIn("allow 60s skew or fix server ntp?", need_text)
        self.assertIn("@env:JWT_SKEW_SEC", need_text)

    def test_header_handles_absent_id_priority_mode(self):
        packet = WirePacket(
            header=WireHeader(
                from_="orch", to="sub", op="SYNC", priority=None, mode=""
            ),
            fields={"sum": "ok"},
        )
        text = humanize(packet)
        self.assertIn("Синхронизация от orch к sub", text)
        self.assertNotIn("приоритет", text)
        self.assertNotIn("режим", text)
        self.assertNotIn("#", text)


class TestM2HCLI(unittest.TestCase):
    def test_m2h_prints_humanized_output(self):
        proc = run_cli("m2h", str(ROOT / "examples" / "TASK.mw"))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("fix token exp validation", proc.stdout)
        self.assertIn("diff + 1line root", proc.stdout)
        self.assertEqual(proc.stderr, "")

    def test_untranspile_alias_prints_humanized_output(self):
        proc = run_cli("untranspile", str(ROOT / "examples" / "TASK_H2M.mw"))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("confirm result matches expectation", proc.stdout)
        self.assertIn("удовлетворение 60", proc.stdout)
        self.assertIn("срочность 20", proc.stdout)
        self.assertEqual(proc.stderr, "")

    def test_m2h_stdin(self):
        text = (ROOT / "examples" / "TASK.mw").read_text(encoding="utf-8")
        proc = run_cli("m2h", "-", input_text=text)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("fix token exp validation", proc.stdout)

    def test_m2h_invalid_file_exits_1_with_stderr(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bad.mw"
            path.write_text(
                "@H v1 orch sub #t1 TASK ^1 ~min\nout: x\n", encoding="utf-8"
            )
            proc = run_cli("m2h", str(path))
            self.assertEqual(proc.returncode, 1)
            self.assertEqual(proc.stdout, "")
            self.assertIn("E_PARSE", proc.stderr)
            self.assertIn(str(path), proc.stderr)

            proc_alias = run_cli("untranspile", str(path))
            self.assertEqual(proc_alias.returncode, 1)
            self.assertIn("E_PARSE", proc_alias.stderr)

    def test_m2h_missing_file_exits_1(self):
        proc = run_cli("m2h", str(ROOT / "examples" / "nope.mw"))
        self.assertEqual(proc.returncode, 1)
        self.assertIn("E_IO", proc.stderr)


if __name__ == "__main__":
    unittest.main()
