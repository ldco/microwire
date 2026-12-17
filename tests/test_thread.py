"""Tests for A2A alignment mechanics: terminal states, ctx, ref warnings."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from microwire import ThreadLedger, WireHeader, WirePacket, parse, serialize
from microwire.types import E_CLOSED, E_SCHEMA, W_INLINE, W_REF

ROOT = Path(__file__).resolve().parent.parent


def strip_eol(text: str) -> str:
    if text.endswith("\r\n"):
        return text[:-2]
    if text.endswith("\n") or text.endswith("\r"):
        return text[:-1]
    return text


def parse_wire(text: str):
    return parse(strip_eol(text))


def run_cli(*args: str):
    return subprocess.run(
        [sys.executable, "-m", "microwire", *args],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
    )


def has_code(issues, code):
    return any(issue.startswith(code + ":") for issue in issues)


def packet(op: str, task_id: str, **fields: str) -> WirePacket:
    return WirePacket(
        header=WireHeader(
            from_="orch",
            to="sub:a",
            task_id=task_id,
            op=op,
            priority=2,
            mode="min",
        ),
        fields=dict(fields),
    )


class TestThreadLedger(unittest.TestCase):
    def test_open_then_ok_closes_branch(self):
        ledger = ThreadLedger()
        task = packet("TASK", "t14", out="diff")
        self.assertEqual(ledger.errors_for(task), [])

        done = packet("OK", "t14", sum="done")
        self.assertEqual(ledger.errors_for(done), [])
        ledger.observe(done)
        self.assertIn("t14", ledger.closed)

        retry = packet("TASK", "t14", out="diff")
        errors = ledger.errors_for(retry)
        self.assertEqual(len(errors), 1)
        self.assertTrue(has_code(errors, E_CLOSED), errors)

    def test_err_and_abort_close_branch(self):
        for op in ("ERR", "ABORT"):
            with self.subTest(op=op):
                ledger = ThreadLedger()
                pkt = packet(op, "t9", sum="x", err="E_REF")
                ledger.observe(pkt)
                self.assertTrue(ledger.is_closed("t9"))
                self.assertTrue(has_code(ledger.errors_for(packet("SYNC", "t9", sum="x")), E_CLOSED))

    def test_child_of_closed_parent_is_closed(self):
        ledger = ThreadLedger()
        ledger.observe(packet("OK", "t14", sum="done"))
        child = packet("TASK", "t14.1", out="fix")
        errors = ledger.errors_for(child)
        self.assertTrue(has_code(errors, E_CLOSED), errors)

    def test_closed_child_does_not_close_parent(self):
        ledger = ThreadLedger()
        ledger.observe(packet("OK", "t14.1", sum="done"))
        self.assertFalse(ledger.is_closed("t14"))
        self.assertEqual(ledger.errors_for(packet("TASK", "t14", out="x")), [])
        self.assertTrue(ledger.is_closed("t14.1.2"))

    def test_new_id_and_hostile_prefix_are_allowed(self):
        ledger = ThreadLedger()
        ledger.observe(packet("OK", "t14", sum="done"))
        # #t140 is not a child of #t14 (boundary is a dot).
        self.assertFalse(ledger.is_closed("t140"))
        self.assertEqual(ledger.errors_for(packet("TASK", "t140", out="x")), [])
        self.assertEqual(ledger.errors_for(packet("TASK", "t15", out="x")), [])

    def test_non_terminal_packets_do_not_close(self):
        ledger = ThreadLedger()
        for op in ("TASK", "CTX", "NEED", "ASK", "SYNC"):
            ledger.observe(packet(op, "t1", sum="x"))
        self.assertEqual(ledger.closed, set())
        self.assertEqual(ledger.errors_for(packet("TASK", "t1", out="x")), [])

    def test_empty_task_id_ignored(self):
        ledger = ThreadLedger()
        ledger.observe(packet("OK", "", sum="done"))
        self.assertEqual(ledger.closed, set())
        self.assertEqual(ledger.errors_for(packet("OK", "", sum="done")), [])


class TestThreadCLI(unittest.TestCase):
    def _write(self, directory: Path, name: str, text: str) -> Path:
        path = directory / name
        path.write_text(text, encoding="utf-8")
        return path

    def test_thread_cli_ok_sequence(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            t1 = self._write(
                d,
                "1.mw",
                "@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=1|m=min|d=m>m|goal=g|out=diff\n",
            )
            t2 = self._write(
                d,
                "2.mw",
                "@H=1|f=sub:a|t=orch|id=t1|op=OK|p=2|m=min|d=m>m|sum=done\n",
            )
            t3 = self._write(
                d,
                "3.mw",
                "@H=1|f=orch|t=sub:a|id=t2|op=TASK|p=1|m=min|d=m>m|goal=g|out=diff\n",
            )
            proc = run_cli("thread", str(t1), str(t2), str(t3))
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            lines = proc.stdout.strip().splitlines()
            self.assertEqual(
                lines,
                [
                    "{0}: ok (#t1)".format(t1),
                    "{0}: ok (#t1)".format(t2),
                    "{0}: ok (#t2)".format(t3),
                ],
            )

    def test_thread_cli_closed_branch_and_child(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            t1 = self._write(
                d,
                "1-task.mw",
                "@H=1|f=orch|t=sub:a|id=t14|op=TASK|p=1|m=min|d=m>m|goal=g|out=diff\n",
            )
            t2 = self._write(
                d,
                "2-ok.mw",
                "@H=1|f=sub:a|t=orch|id=t14|op=OK|p=2|m=min|d=m>m|sum=done\n",
            )
            t3 = self._write(
                d,
                "3-retry.mw",
                "@H=1|f=orch|t=sub:a|id=t14|op=TASK|p=1|m=min|d=m>m|goal=g|out=diff\n",
            )
            t4 = self._write(
                d,
                "4-child.mw",
                "@H=1|f=orch|t=sub:a|id=t14.1|op=TASK|p=1|m=min|d=m>m|goal=g|out=diff\n",
            )
            proc = run_cli("thread", str(t1), str(t2), str(t3), str(t4))
            self.assertEqual(proc.returncode, 1)
            lines = proc.stdout.strip().splitlines()
            self.assertEqual(lines[0], "{0}: ok (#t14)".format(t1))
            self.assertEqual(lines[1], "{0}: ok (#t14)".format(t2))
            self.assertTrue(lines[2].startswith("{0}: E_CLOSED ".format(t3)), lines[2])
            self.assertTrue(lines[3].startswith("{0}: E_CLOSED ".format(t4)), lines[3])

    def test_thread_cli_accepts_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            t1 = self._write(
                d,
                "1.mw",
                "@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=1|m=min|d=m>m|goal=g|in=@file:1.mw|out=diff\n",
            )
            proc = run_cli("thread", str(t1), "--root", str(d))
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertIn("ok (#t1)", proc.stdout)


class TestCtxValidation(unittest.TestCase):
    def test_valid_ctx_accepted(self):
        for value in ("c1", "chain_7", "A.B-c_9", "x" + "a" * 31):
            with self.subTest(value=value):
                text = (
                    "@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=2|m=min|d=m>m|"
                    "goal=g|ctx={0}|out=diff\n"
                ).format(value)
                result = parse_wire(text)
                self.assertTrue(result.ok, result.errors)
                assert result.packet is not None
                self.assertEqual(result.packet.fields["ctx"], value)

    def test_invalid_ctx_is_e_ctx(self):
        bad_values = ("", "1chain", "-x", "bad space", "x" * 33, "a/b", "контекст")
        for value in bad_values:
            with self.subTest(value=value):
                formatted = '"{0}"'.format(value) if " " in value else value
                text = (
                    "@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=2|m=min|d=m>m|"
                    "goal=g|ctx={0}|out=diff\n"
                ).format(formatted)
                result = parse_wire(text)
                self.assertFalse(result.ok, (value, result.errors))
                self.assertTrue(has_code(result.errors, E_SCHEMA), result.errors)

    def test_ctx_round_trips(self):
        text = (
            "@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=2|m=min|d=m>m|"
            "goal=g|ctx=chain_7|out=diff\n"
        )
        result = parse_wire(text)
        self.assertTrue(result.ok, result.errors)
        assert result.packet is not None
        again = parse_wire(serialize(result.packet))
        self.assertTrue(again.ok, again.errors)
        assert again.packet is not None
        self.assertEqual(again.packet.fields["ctx"], "chain_7")


class TestArtifactReferenceWarnings(unittest.TestCase):
    def test_inline_over_240_warns_not_fails(self):
        long_value = "x" * 241
        cases = {
            "sum": "@H=1|f=sub:a|t=orch|id=t1|op=OK|p=2|m=min|d=m>m|sum={0}\n",
            "out": "@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=2|m=min|d=m>m|goal=g|out={0}\n",
            "must": (
                "@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=2|m=min|d=m>m|"
                "goal=g|out=diff|must={0}\n"
            ),
            "no": (
                "@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=2|m=min|d=m>m|"
                "goal=g|out=diff|no={0}\n"
            ),
        }
        for key, template in cases.items():
            with self.subTest(key=key):
                result = parse_wire(template.format(long_value))
                self.assertTrue(result.ok, result.errors)
                self.assertTrue(
                    has_code(result.warnings, W_INLINE), (key, result.warnings)
                )

    def test_exactly_240_chars_no_inline_warning(self):
        text = (
            "@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=2|m=min|d=m>m|"
            "goal=g|out={0}\n".format("x" * 240)
        )
        result = parse_wire(text)
        self.assertTrue(result.ok, result.errors)
        self.assertFalse(has_code(result.warnings, W_INLINE), result.warnings)

    def test_ref_without_reference_token_warns(self):
        text = (
            "@H=1|f=sub:a|t=orch|id=t1|op=OK|p=2|m=min|d=m>m|"
            "sum=done|ref=\"see wiki page 5\"\n"
        )
        result = parse_wire(text)
        self.assertTrue(result.ok, result.errors)
        self.assertTrue(has_code(result.warnings, W_REF), result.warnings)

    def test_ref_with_reference_token_no_warning(self):
        for value in (
            "@art:lint_report_42",
            "@file:README.md#L1-5",
            "@mem:notes",
            "@env:JWT_SKEW_SEC",
        ):
            with self.subTest(value=value):
                text = (
                    "@H=1|f=sub:a|t=orch|id=t1|op=OK|p=2|m=min|d=m>m|"
                    "sum=done|ref={0}\n".format(value)
                )
                result = parse_wire(text)
                self.assertTrue(result.ok, result.errors)
                self.assertFalse(has_code(result.warnings, W_REF), (value, result.warnings))

    def test_warnings_do_not_fail_check_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "warn.mw"
            path.write_text(
                "@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=2|m=min|d=m>m|"
                "goal=g|out={0}\n".format("x" * 250),
                encoding="utf-8",
            )
            proc = run_cli("check", str(path))
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertIn("W_INLINE", proc.stdout)

            path2 = Path(tmp) / "warnref.mw"
            path2.write_text(
                "@H=1|f=sub:a|t=orch|id=t1|op=OK|p=2|m=min|d=m>m|"
                "sum=done|ref=\"plain text only\"\n",
                encoding="utf-8",
            )
            proc2 = run_cli("check", str(path2))
            self.assertEqual(proc2.returncode, 0, proc2.stdout + proc2.stderr)
            self.assertIn("W_REF", proc2.stdout)


if __name__ == "__main__":
    unittest.main()
