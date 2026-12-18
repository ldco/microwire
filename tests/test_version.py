"""Version consistency checks across VERSION, SPEC_VERSION and docs/SPEC.md."""

from __future__ import annotations

import unittest
from pathlib import Path

from microwire.types import SPEC_VERSION

ROOT = Path(__file__).resolve().parents[1]


class TestVersion(unittest.TestCase):
    def test_version_sources_match(self):
        version_file = (ROOT / "VERSION").read_text(encoding="utf-8")
        self.assertEqual(
            version_file,
            SPEC_VERSION + "\n",
            "VERSION file must equal microwire.types.SPEC_VERSION",
        )
        self.assertEqual(
            SPEC_VERSION,
            "1.3.0",
            "microwire.types.SPEC_VERSION must be 1.3.0",
        )
        spec_first_line = (
            (ROOT / "docs" / "SPEC.md")
            .read_text(encoding="utf-8")
            .splitlines()[0]
        )
        self.assertIn(
            "v" + SPEC_VERSION,
            spec_first_line,
            "docs/SPEC.md first line must contain v" + SPEC_VERSION,
        )


if __name__ == "__main__":
    unittest.main()
