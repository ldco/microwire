"""Light smoke tests for tools/bench_tokens.py (stdlib + subprocess only)."""

from __future__ import annotations

import re
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "tools" / "bench_tokens.py"


def run_script(*args: str):
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        timeout=60,
    )


class TestBenchScript(unittest.TestCase):
    def test_script_exists(self):
        self.assertTrue(SCRIPT.is_file(), "missing tools/bench_tokens.py")

    def test_help_returns_zero(self):
        proc = run_script("--help")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("usage", proc.stdout.lower())
        for flag in ("--list", "--json", "--no-ollama"):
            self.assertIn(flag, proc.stdout)

    def test_list_reports_seven_scenarios(self):
        proc = run_script("--list")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        match = re.search(r"(\d+)\s+scenarios", proc.stdout, re.IGNORECASE)
        self.assertIsNotNone(match, proc.stdout)
        assert match is not None
        self.assertEqual(int(match.group(1)), 7)
        for index in range(1, 8):
            self.assertIn("S{0} ".format(index), proc.stdout)


if __name__ == "__main__":
    unittest.main()
