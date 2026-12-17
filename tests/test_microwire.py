"""Acceptance tests for the Microwire engine (TZ §5)."""

from __future__ import annotations

import glob
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from microwire import (
    AgentProfile,
    InMemoryMemoryStore,
    InMemoryStore,
    RefError,
    Refs,
    WireHeader,
    WirePacket,
    WireTable,
    apply_policy,
    choose_mode,
    parse,
    serialize,
)
from microwire.serializer import expand_tables
from microwire.types import (
    E_HEADER,
    E_MISSING,
    E_MODE,
    E_REF,
    E_SIZE,
    E_TBL,
    E_TRUNC,
    E_U,
    W_FALLBACK,
    W_SHIFT,
    W_UNKNOWN,
    W_WEAK_TABLES,
)

ROOT = Path(__file__).resolve().parent.parent


def run_cli(*args: str):
    return subprocess.run(
        [sys.executable, "-m", "microwire", *args],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
    )


def make_packet(op="TASK", fields=None, tables=None, mode=""):
    header = WireHeader(
        from_="orch",
        to="sub:a",
        task_id="t1",
        op=op,
        priority=2,
        mode=mode,
    )
    return WirePacket(
        header=header,
        fields=dict(fields or {}),
        tables=list(tables or []),
    )


def has_code(issues, code):
    return any(issue.startswith(code + ":") for issue in issues)


PACKETS = {
    "TASK": (
        "@H v1 orch->sub:auth #t14.1 TASK ^1 ~min\n"
        "in: @file:SPEC.md#L1-10\n"
        "goal: fix token exp validation\n"
        "out: diff + 1line root\n"
        "no: full rewrite\n"
    ),
    "CTX": (
        "@H v1 orch->sub:auth #t14.1 CTX ^2 ~std\n"
        "in: @art:ctx_7\n"
        "goal: add context\n"
        "sum: context updated\n"
    ),
    "ABORT": (
        "@H v1 orch->sub:auth #t14.1 ABORT ^1 ~min\n"
        "sum: stop branch\n"
    ),
    "OK": (
        "@H v1 sub:auth->orch #t14.1 OK ^2 ~min\n"
        "sum: done\n"
        "ref: @art:patch_1\n"
    ),
    "ERR": (
        "@H v1 sub:auth->orch #t14.1 ERR ^1 ~min\n"
        "err: E_REF missing artifact\n"
        "sum: could not apply\n"
    ),
    "NEED": (
        "@H v1 sub:auth->orch #t14.1 NEED ^1 ~min\n"
        "sum: missing env\n"
        "ask: allow 60s skew?\n"
    ),
    "ASK": (
        "@H v1 p:a<>p:b #t42 ASK ^2 ~std\n"
        "ask: which schema version?\n"
        "out: yes|no\n"
    ),
    "SYNC": (
        "@H v1 sub:auth->orch #t14.1 SYNC ^3 ~min\n"
        "sum: progress 50%\n"
    ),
}


class TestRoundTrip(unittest.TestCase):
    def test_round_trip_all_operators(self):
        for op, text in PACKETS.items():
            with self.subTest(op=op):
                first = parse(text)
                self.assertTrue(first.ok, first.errors)
                self.assertFalse(first.used_fallback)
                self.assertIsNotNone(first.packet)
                self.assertEqual(first.packet.header.op, op)

                rendered = serialize(first.packet)
                second = parse(rendered)
                self.assertTrue(second.ok, second.errors)
                self.assertEqual(second.packet.header, first.packet.header)
                self.assertEqual(second.packet.fields, first.packet.fields)
                self.assertEqual(second.packet.tables, first.packet.tables)
                self.assertEqual(second.packet.extras, first.packet.extras)

    def test_round_trip_with_tables_and_multiline(self):
        text = (
            "@H v1 sub:lint->orch #t15 OK ^2 ~min\n"
            "sum: first line\n"
            "second line\n"
            "ask: q1\n"
            "q2\n"
            "@tbl[lint:f,l,sev,msg]\n"
            "a.ts,12,E,unused_var\n"
            "b.ts,,W,\n"
            "@tbl[col1,col2]\n"
            "x,y\n"
        )
        result = parse(text)
        self.assertTrue(result.ok, result.errors)
        rendered = serialize(result.packet)
        again = parse(rendered)
        self.assertTrue(again.ok, again.errors)
        self.assertEqual(again.packet.fields, result.packet.fields)
        self.assertEqual(again.packet.tables, result.packet.tables)
        self.assertEqual(again.packet.header, result.packet.header)
        self.assertEqual(again.packet.fields["sum"], "first line\nsecond line")
        self.assertEqual(again.packet.fields["ask"], "q1\nq2")


class TestHeaderHierarchyAndDirections(unittest.TestCase):
    def test_task_id_hierarchy(self):
        for task_id in ("t14", "t14.1", "t14.1.2"):
            text = (
                "@H v1 orch->sub:a #{0} SYNC ^2 ~min\n"
                "sum: ping\n"
            ).format(task_id)
            result = parse(text)
            self.assertTrue(result.ok, result.errors)
            self.assertEqual(result.packet.header.task_id, task_id)
            rendered = serialize(result.packet)
            self.assertIn("#" + task_id, rendered)

    def test_directions_arrow_and_peer(self):
        arrow = parse(
            "@H v1 orch->sub:auth #t1 TASK ^1 ~min\nout: diff\n"
        )
        self.assertTrue(arrow.ok, arrow.errors)
        self.assertEqual(arrow.packet.header.direction, "->")
        self.assertEqual(arrow.packet.header.from_, "orch")
        self.assertEqual(arrow.packet.header.to, "sub:auth")

        peer = parse(
            "@H v1 p:a<>p:b #t2 SYNC ^2 ~std\nsum: sync\n"
        )
        self.assertTrue(peer.ok, peer.errors)
        self.assertEqual(peer.packet.header.direction, "<>")
        self.assertEqual(peer.packet.header.from_, "p:a")
        self.assertEqual(peer.packet.header.to, "p:b")
        self.assertIn("p:a<>p:b", serialize(peer.packet))

    def test_header_version_omitted_means_v1(self):
        result = parse("@H orch->sub:a #t1 TASK ^1 ~min\nout: x\n")
        self.assertTrue(result.ok, result.errors)
        self.assertEqual(result.packet.header.version, 1)
        self.assertTrue(serialize(result.packet).startswith("@H v1 "))

    def test_nameless_header_fields_round_trip(self):
        result = parse(
            "@H v1 nikita+lad->ext:legal #t1 SYNC ^3 ~safe\nsum: hi\n"
        )
        self.assertTrue(result.ok, result.errors)
        self.assertEqual(result.packet.header.from_, "nikita+lad")


class TestTables(unittest.TestCase):
    def test_multiple_rows_empty_quoted_and_escapes(self):
        text = (
            "@H v1 orch->sub:lint #t15 OK ^2 ~min\n"
            "sum: report\n"
            "@tbl[lint:f,l,sev,msg]\n"
            "a.ts,12,E,unused_var\n"
            "b.ts,,W,\n"
            '"c,d.ts",4,E,"quoted, value"\n'
            "d.ts,5,E,escaped\\,comma\\nsecond line\\\\end\n"
        )
        result = parse(text)
        self.assertTrue(result.ok, result.errors)
        self.assertEqual(len(result.packet.tables), 1)
        table = result.packet.tables[0]
        self.assertEqual(table.name, "lint")
        self.assertEqual(table.columns, ["f", "l", "sev", "msg"])
        self.assertEqual(
            table.rows,
            [
                ["a.ts", "12", "E", "unused_var"],
                ["b.ts", "", "W", ""],
                ["c,d.ts", "4", "E", "quoted, value"],
                ["d.ts", "5", "E", "escaped,comma\nsecond line\\end"],
            ],
        )

        rendered = serialize(result.packet)
        self.assertIn("@tbl[lint:f,l,sev,msg]", rendered)
        self.assertIn("c\\,d.ts", rendered)
        again = parse(rendered)
        self.assertTrue(again.ok, again.errors)
        self.assertEqual(again.packet.tables[0].rows, table.rows)

    def test_unnamed_table_and_termination_on_key(self):
        text = (
            "@H v1 sub:a->orch #t1 OK ^2 ~min\n"
            "sum: ok\n"
            "@tbl[col1,col2]\n"
            "x,1\n"
            "y,2\n"
            "ref: @art:a1\n"
        )
        result = parse(text)
        self.assertTrue(result.ok, result.errors)
        table = result.packet.tables[0]
        self.assertIsNone(table.name)
        self.assertEqual(table.columns, ["col1", "col2"])
        self.assertEqual(table.rows, [["x", "1"], ["y", "2"]])
        self.assertEqual(result.packet.fields["ref"], "@art:a1")

    def test_table_terminates_on_blank_line(self):
        text = (
            "@H v1 sub:a->orch #t1 OK ^2 ~min\n"
            "sum: ok\n"
            "@tbl[a,b]\n"
            "1,2\n"
            "\n"
            "sum: tail\n"
        )
        result = parse(text)
        self.assertTrue(result.ok, result.errors)
        self.assertEqual(len(result.packet.tables), 1)
        self.assertEqual(result.packet.tables[0].rows, [["1", "2"]])
        self.assertIn("tail", result.packet.fields["sum"])

    def test_cell_quoting_round_trip_for_leading_quote_and_edge_whitespace(self):
        rows = [
            ['"quoted', "v"],
            ['"', ""],
            ["plain", " pad "],
            [" leading", "trailing "],
            [' "both ', '"a,i\\m"'],
        ]
        packet = make_packet(
            op="OK",
            fields={"sum": "table"},
            tables=[WireTable(name="q", columns=["c1", "c2"], rows=rows)],
            mode="min",
        )
        rendered = serialize(packet)
        # The leading-quote cell is CSV-quoted with the internal quote doubled,
        # and cells with edge whitespace are quoted to preserve the spaces.
        self.assertIn('"""quoted",v', rendered)
        self.assertIn('plain," pad "', rendered)

        again = parse(rendered)
        self.assertTrue(again.ok, again.errors)
        self.assertEqual(again.packet.tables[0].rows, rows)

        # A cell that is just an edge-space string and a quoted empty cell.
        self.assertEqual(
            parse(rendered).packet.tables[0].rows[1], ['"', ""]
        )

    def test_expand_tables_helper(self):
        packet = make_packet(
            op="OK",
            fields={"sum": "existing"},
            tables=[
                WireTable(
                    name="t",
                    columns=["c1", "c2"],
                    rows=[["a", "b"], ["c", "d"]],
                )
            ],
        )
        expanded = expand_tables(packet)
        self.assertEqual(expanded.tables, [])
        self.assertIn("existing", expanded.fields["sum"])
        self.assertIn("- tbl:t | c1: a; c2: b", expanded.fields["sum"])
        self.assertIn("- tbl:t | c1: c; c2: d", expanded.fields["sum"])
        self.assertNotIn("@tbl[", serialize(expanded))


class TestMultilineFields(unittest.TestCase):
    def test_sum_and_ask_continuations(self):
        text = (
            "@H v1 sub:auth->orch #t14.1 NEED ^1 ~min\n"
            "sum: line one\n"
            "line two\n"
            "line three\n"
            "ask: question first line\n"
            "second line of ask\n"
        )
        result = parse(text)
        self.assertTrue(result.ok, result.errors)
        self.assertEqual(
            result.packet.fields["sum"], "line one\nline two\nline three"
        )
        self.assertEqual(
            result.packet.fields["ask"],
            "question first line\nsecond line of ask",
        )

    def test_multiline_round_trip(self):
        result = parse(PACKETS["NEED"] + "ask continuation\n")
        self.assertTrue(result.ok, result.errors)
        again = parse(serialize(result.packet))
        self.assertTrue(again.ok, again.errors)
        self.assertEqual(again.packet.fields, result.packet.fields)


class TestDirtyLLMOutput(unittest.TestCase):
    def test_packet_in_code_fence(self):
        text = (
            "```text\n"
            "@H v1 orch->sub:a #t1 TASK ^2 ~std\n"
            "out: ok\n"
            "```\n"
        )
        result = parse(text)
        self.assertTrue(result.ok, result.errors)
        self.assertFalse(result.used_fallback)
        self.assertEqual(result.packet.header.op, "TASK")

    def test_plain_code_fence(self):
        text = (
            "```\n"
            "@H v1 orch->sub:a #t1 SYNC ^2 ~min\n"
            "sum: hi\n"
            "```\n"
        )
        result = parse(text)
        self.assertTrue(result.ok, result.errors)
        self.assertFalse(result.used_fallback)

    def test_preamble_before_header_shift(self):
        text = (
            "Here is the packet:\n"
            "\n"
            "@H v1 orch->sub:a #t1 TASK ^2 ~std\n"
            "out: ok\n"
        )
        result = parse(text)
        self.assertTrue(result.ok, result.errors)
        self.assertFalse(result.used_fallback)
        self.assertTrue(has_code(result.warnings, W_SHIFT), result.warnings)
        self.assertEqual(result.packet.header.op, "TASK")

    def test_preamble_then_fenced_packet(self):
        text = (
            "Sure, here it is:\n"
            "```text\n"
            "@H v1 orch->sub:a #t1 SYNC ^2 ~min\n"
            "sum: ok\n"
            "```\n"
            "Hope this helps.\n"
        )
        result = parse(text)
        self.assertTrue(result.ok, result.errors)
        self.assertFalse(result.used_fallback)
        self.assertEqual(result.packet.fields["sum"], "ok")

    def test_free_text_fallback(self):
        text = "I could not complete the task because the file is missing."
        result = parse(text)
        self.assertFalse(result.ok)
        self.assertTrue(result.used_fallback)
        self.assertIsNotNone(result.packet)
        self.assertEqual(result.packet.header.op, "OK")
        self.assertEqual(result.packet.raw, text)
        self.assertIn("could not complete", result.packet.fields["sum"])
        self.assertTrue(has_code(result.warnings, W_FALLBACK), result.warnings)

    def test_header_beyond_three_lines_is_fallback(self):
        text = (
            "line one\n"
            "line two\n"
            "line three\n"
            "@H v1 orch->sub:a #t1 TASK ^2 ~std\n"
            "out: ok\n"
        )
        result = parse(text)
        self.assertTrue(result.used_fallback)
        self.assertTrue(has_code(result.warnings, W_FALLBACK))

    def test_fallback_never_raises_and_truncates(self):
        text = "bare words " * 100
        result = parse(text)
        self.assertTrue(result.used_fallback)
        summary = result.packet.fields["sum"]
        self.assertLess(len(summary), len(text))
        self.assertTrue(summary.endswith("..."))


class TestPolicy(unittest.TestCase):
    def test_choose_mode(self):
        self.assertEqual(choose_mode(AgentProfile(tier="strong")), "min")
        self.assertEqual(choose_mode(AgentProfile(tier="unknown")), "std")
        self.assertEqual(choose_mode(AgentProfile(tier="weak")), "safe")
        self.assertEqual(choose_mode(AgentProfile(tier="weird")), "std")

    def test_strong_gets_min(self):
        packet = make_packet(fields={"goal": "x"})
        applied = apply_policy(packet, AgentProfile(tier="strong"))
        self.assertEqual(applied.header.mode, "min")
        self.assertEqual(applied.fields, {"goal": "x"})
        self.assertIn("~min", serialize(applied))

    def test_unknown_gets_std_out_and_max(self):
        packet = make_packet(fields={"goal": "x"})
        applied = apply_policy(packet, AgentProfile(tier="unknown"))
        self.assertEqual(applied.header.mode, "std")
        self.assertEqual(applied.fields["out"], "short summary + refs")
        self.assertEqual(applied.fields["max"], "120 tok")
        rendered = serialize(applied)
        self.assertIn("~std", rendered)
        self.assertIn("out: short summary + refs", rendered)
        self.assertIn("max: 120 tok", rendered)

    def test_unknown_keeps_existing_out_and_max(self):
        packet = make_packet(fields={"out": "custom out", "max": "50 tok"})
        applied = apply_policy(packet, AgentProfile(tier="unknown"))
        self.assertEqual(applied.fields["out"], "custom out")
        self.assertEqual(applied.fields["max"], "50 tok")

    def test_weak_gets_safe_must_no_and_list_tables(self):
        table = WireTable(
            name="lint",
            columns=["f", "sev"],
            rows=[["a.ts", "E"], ["b.ts", "W"]],
        )
        packet = make_packet(fields={"sum": "report"}, tables=[table])
        profile = AgentProfile(tier="weak", supports_tables=False)
        applied = apply_policy(packet, profile)

        self.assertEqual(applied.header.mode, "safe")
        self.assertTrue(applied.fields["must"])
        self.assertTrue(applied.fields["no"])
        self.assertEqual(applied.tables, [])
        self.assertIn("- tbl:lint | f: a.ts; sev: E", applied.fields["sum"])
        self.assertIn("- tbl:lint | f: b.ts; sev: W", applied.fields["sum"])
        self.assertTrue(has_code(applied.warnings, W_WEAK_TABLES))

        rendered = serialize(applied)
        self.assertNotIn("@tbl[", rendered)
        self.assertIn("~safe", rendered)
        self.assertIn("must:", rendered)
        self.assertIn("no:", rendered)
        self.assertIn("f: a.ts", rendered)

    def test_weak_expands_tables_even_if_profile_claims_support(self):
        table = WireTable(columns=["a"], rows=[["1"]])
        packet = make_packet(fields={"sum": "x"}, tables=[table])
        applied = apply_policy(
            packet, AgentProfile(tier="weak", supports_tables=True)
        )
        self.assertEqual(applied.tables, [])
        self.assertIn("- tbl | a: 1", applied.fields["sum"])
        self.assertTrue(has_code(applied.warnings, W_WEAK_TABLES))

    def test_explicit_sender_mode_is_not_overridden(self):
        packet = make_packet(fields={"goal": "x"}, mode="min")
        applied = apply_policy(packet, AgentProfile(tier="unknown"))
        self.assertEqual(applied.header.mode, "min")
        self.assertEqual(applied.fields["out"], "short summary + refs")
        self.assertEqual(applied.fields["max"], "120 tok")

    def test_explicit_mode_with_weak_and_tables_warns(self):
        table = WireTable(columns=["a"], rows=[["1"]])
        packet = make_packet(fields={"sum": "x"}, tables=[table], mode="min")
        applied = apply_policy(packet, AgentProfile(tier="weak"))
        self.assertEqual(applied.header.mode, "min")
        self.assertTrue(has_code(applied.warnings, W_WEAK_TABLES))
        self.assertEqual(applied.tables, [])

    def test_serializer_expands_tables_when_profile_disallows(self):
        table = WireTable(name="t", columns=["a"], rows=[["1"]])
        packet = make_packet(op="OK", fields={"sum": "s"}, tables=[table])
        rendered = serialize(packet, AgentProfile(tier="strong", supports_tables=False))
        self.assertNotIn("@tbl[", rendered)
        self.assertIn("- tbl:t | a: 1", rendered)
        self.assertIn("@tbl[t:a]", serialize(packet))


class TestRefsSecurity(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.root = self.tmp / "root"
        self.root.mkdir()
        (self.root / "a.txt").write_text("one\ntwo\nthree\n", encoding="utf-8")
        self.outside = self.tmp / "secret.txt"
        self.outside.write_text("top secret", encoding="utf-8")
        self.refs = Refs(
            root=self.root,
            allow_env=["SAFE"],
            artifacts=InMemoryStore({"art1": "artifact body"}),
            memory=InMemoryMemoryStore({"mem1": "remembered"}),
            environ={"SAFE": "42"},
            max_tokens=5,
        )

    def tearDown(self):
        self._tmp.cleanup()

    def test_env_outside_allowlist_refused(self):
        with self.assertRaises(RefError) as ctx:
            self.refs.resolve("@env:SECRET")
        self.assertEqual(ctx.exception.code, "env_denied")

    def test_env_in_allowlist_resolves(self):
        resolved = self.refs.resolve("@env:SAFE")
        self.assertEqual(resolved.content, "42")
        self.assertEqual(resolved.kind, "env")

    def test_file_traversal_refused(self):
        with self.assertRaises(RefError) as ctx:
            self.refs.resolve("@file:../secret.txt")
        self.assertEqual(ctx.exception.code, "traversal")

        with self.assertRaises(RefError) as ctx2:
            self.refs.resolve("@file:" + str(self.outside))
        self.assertEqual(ctx2.exception.code, "traversal")

    def test_file_resolution_and_line_range(self):
        resolved = self.refs.resolve("@file:a.txt#L2-3")
        self.assertEqual(resolved.content, "two\nthree")
        self.assertEqual(resolved.line_start, 2)
        self.assertEqual(resolved.line_end, 3)

        missing = Refs(root=self.root)
        with self.assertRaises(RefError) as ctx:
            missing.resolve("@file:missing.txt")
        self.assertEqual(ctx.exception.code, "not_found")

    def test_artifact_memory_and_truncation(self):
        self.assertEqual(self.refs.resolve("@art:art1").content, "artifact body")
        self.assertEqual(self.refs.resolve("@mem:mem1").content, "remembered")

        big = InMemoryStore({"big": "x" * 100})
        refs = Refs(artifacts=big, max_tokens=5)
        resolved = refs.resolve("@art:big")
        self.assertTrue(resolved.truncated)
        self.assertIsNone(resolved.content)
        self.assertIn("over", resolved.summary)
        self.assertIn("@art:big", resolved.summary)

    def test_parser_uses_only_in_and_ref_for_links(self):
        with self.assertRaises(RefError):
            self.refs.resolve("@file:../secret.txt")

        # @file in sum: is plain text, not a reference.
        text = (
            "@H v1 sub:a->orch #t1 OK ^2 ~min\n"
            "sum: see @file:../secret.txt for details\n"
        )
        result = parse(text, refs=self.refs)
        self.assertTrue(result.ok, result.errors)

        # @file in ref: is a reference and traversal is E_REF.
        bad = (
            "@H v1 sub:a->orch #t1 OK ^2 ~min\n"
            "sum: ok\n"
            "ref: @file:../secret.txt\n"
        )
        result2 = parse(bad, refs=self.refs)
        self.assertFalse(result2.ok)
        self.assertTrue(has_code(result2.errors, E_REF), result2.errors)

        # @env outside the allowlist in ref: is E_REF.
        env_bad = (
            "@H v1 sub:a->orch #t1 NEED ^1 ~min\n"
            "sum: blocked\n"
            "ask: allow env\n"
            "ref: @env:SECRET\n"
        )
        result3 = parse(env_bad, refs=self.refs)
        self.assertFalse(result3.ok)
        self.assertTrue(has_code(result3.errors, E_REF), result3.errors)

        # @file inside root in ref: passes.
        good = (
            "@H v1 sub:a->orch #t1 OK ^2 ~min\n"
            "sum: ok\n"
            "ref: @file:a.txt#L1\n"
        )
        result4 = parse(good, refs=self.refs)
        self.assertTrue(result4.ok, result4.errors)

    def test_parser_with_root_kwarg(self):
        text = (
            "@H v1 sub:a->orch #t1 OK ^2 ~min\n"
            "sum: ok\n"
            "ref: @file:missing.txt\n"
        )
        result = parse(text, root=str(self.root))
        self.assertFalse(result.ok)
        self.assertTrue(has_code(result.errors, E_REF))

    def test_check_env_false_skips_env_allowlist(self):
        text = (
            "@H v1 sub:a->orch #t1 NEED ^1 ~min\n"
            "sum: blocked\n"
            "ask: allow env\n"
            "ref: @env:SECRET\n"
        )
        result = parse(text, refs=self.refs, check_env=False)
        self.assertTrue(result.ok, result.errors)


class TestValidator(unittest.TestCase):
    def test_bad_header(self):
        bad_headers = [
            "@H v1 orch sub #t1 TASK ^1 ~min\nout: x\n",
            "@H v1 orch->sub #t1 BOGUS ^1 ~min\n",
            "@H v1 orch->sub #t1 TASK ^9 ~min\nout: x\n",
            "@H v1 orch->sub #t1 TASK ^1 ~fast\nout: x\n",
            "@H v1 orch->sub t1 TASK ^1 ~min\nout: x\n",
            "@H v2 orch->sub #t1 TASK ^1 ~min\nout: x\n",
            "@H v1 orch->sub #t1 TASK ^1\nout: x\n",
        ]
        for text in bad_headers:
            with self.subTest(text=text.splitlines()[0]):
                result = parse(text)
                self.assertFalse(result.ok)
                self.assertTrue(
                    has_code(result.errors, E_HEADER), result.errors
                )

    def test_column_mismatch_is_e_tbl(self):
        text = (
            "@H v1 sub:a->orch #t1 OK ^2 ~min\n"
            "sum: ok\n"
            "@tbl[t:a,b,c]\n"
            "1,2\n"
        )
        result = parse(text)
        self.assertFalse(result.ok)
        self.assertTrue(has_code(result.errors, E_TBL), result.errors)

    def test_malformed_table_header_is_e_tbl(self):
        for header in ("@tbl[a,,b]", "@tbl[]", "@tbl", "@tbl[:]"):
            with self.subTest(header=header):
                text = (
                    "@H v1 sub:a->orch #t1 OK ^2 ~min\n"
                    "sum: ok\n" + header + "\n"
                )
                result = parse(text)
                self.assertFalse(result.ok)
                self.assertTrue(has_code(result.errors, E_TBL), result.errors)

    def test_unclosed_table_is_e_trunc(self):
        text = (
            "@H v1 sub:a->orch #t1 OK ^2 ~min\n"
            "sum: ok\n"
            "@tbl[t:a,b\n"
            "1,2\n"
        )
        result = parse(text)
        self.assertFalse(result.ok)
        self.assertTrue(has_code(result.errors, E_TRUNC), result.errors)

    def test_task_without_out_is_e_missing(self):
        text = "@H v1 orch->sub:a #t1 TASK ^1 ~min\ngoal: do something\n"
        result = parse(text)
        self.assertFalse(result.ok)
        self.assertTrue(has_code(result.errors, E_MISSING), result.errors)

    def test_ok_and_err_missing_required_fields(self):
        ok_missing = parse("@H v1 sub:a->orch #t1 OK ^2 ~min\ngoal: x\n")
        self.assertFalse(ok_missing.ok)
        self.assertTrue(has_code(ok_missing.errors, E_MISSING))

        err_missing = parse("@H v1 sub:a->orch #t1 ERR ^2 ~min\ngoal: x\n")
        self.assertFalse(err_missing.ok)
        self.assertTrue(has_code(err_missing.errors, E_MISSING))

    def test_need_and_ask_without_ask_are_e_missing(self):
        for op in ("NEED", "ASK"):
            with self.subTest(op=op):
                # SPEC §8: ask: is mandatory; sum: is not a substitute.
                result = parse(
                    "@H v1 sub:a->orch #t1 {0} ^1 ~min\ngoal: x\nsum: context\n".format(op)
                )
                self.assertFalse(result.ok)
                self.assertTrue(has_code(result.errors, E_MISSING), result.errors)

    def test_need_and_ask_with_ask_are_valid(self):
        for op in ("NEED", "ASK"):
            with self.subTest(op=op):
                result = parse(
                    "@H v1 sub:a->orch #t1 {0} ^1 ~min\nask: what now?\n".format(op)
                )
                self.assertTrue(result.ok, result.errors)

    def test_size_limit_e_size(self):
        text = PACKETS["SYNC"]
        size = len(text.encode("utf-8"))
        self.assertTrue(parse(text, max_bytes=size).ok)
        result = parse(text, max_bytes=size - 1)
        self.assertFalse(result.ok)
        self.assertTrue(has_code(result.errors, E_SIZE), result.errors)

    def test_unknown_key_warns_not_errors(self):
        text = (
            "@H v1 orch->sub:a #t1 SYNC ^2 ~min\n"
            "sum: ok\n"
            "foo: bar\n"
        )
        result = parse(text)
        self.assertTrue(result.ok, result.errors)
        self.assertTrue(has_code(result.warnings, W_UNKNOWN))
        self.assertEqual(result.packet.extras["foo"], "bar")

    def test_warnings_are_mirrored_on_packet(self):
        result = parse("@H v1 orch->sub:a #t1 SYNC ^2 ~min\nsum: ok\nfoo: bar\n")
        self.assertEqual(result.packet.warnings, result.warnings)


class TestExamples(unittest.TestCase):
    def test_one_valid_example_per_operator(self):
        operators = ("TASK", "CTX", "ABORT", "OK", "ERR", "NEED", "ASK", "SYNC")
        for op in operators:
            path = ROOT / "examples" / (op + ".mw")
            self.assertTrue(path.is_file(), "missing example: {0}".format(path))
            result = parse(path.read_text(encoding="utf-8"))
            self.assertTrue(result.ok, (op, result.errors))
            self.assertEqual(result.packet.header.op, op)

    def test_cli_check_examples_with_root(self):
        files = sorted(glob.glob(str(ROOT / "examples" / "*.mw")))
        self.assertEqual(len(files), 9)
        proc = run_cli("check", *files, "--root", ".")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(proc.stderr, "")


class TestCLI(unittest.TestCase):
    def test_check_valid_file(self):
        proc = run_cli("check", str(ROOT / "examples" / "TASK.mw"), "--root", ".")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_check_bad_header_format_and_exit_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bad.mw"
            path.write_text(
                "@H v1 orch sub #t1 TASK ^1 ~min\nout: x\n",
                encoding="utf-8",
            )
            proc = run_cli("check", str(path))
            self.assertEqual(proc.returncode, 1)
            line = proc.stdout.strip().splitlines()[0]
            self.assertRegex(
                line,
                r"^" + str(path).replace("\\", "\\\\") + r":1: E_HEADER .+",
            )

    def test_check_table_and_missing_codes(self):
        with tempfile.TemporaryDirectory() as tmp:
            tbl = Path(tmp) / "tbl.mw"
            tbl.write_text(
                "@H v1 sub:a->orch #t1 OK ^2 ~min\n"
                "sum: ok\n"
                "@tbl[t:a,b]\n"
                "1,2,3\n",
                encoding="utf-8",
            )
            proc = run_cli("check", str(tbl))
            self.assertEqual(proc.returncode, 1)
            self.assertIn(":4: E_TBL ", proc.stdout)

            missing = Path(tmp) / "miss.mw"
            missing.write_text(
                "@H v1 orch->sub:a #t1 TASK ^1 ~min\ngoal: x\n",
                encoding="utf-8",
            )
            proc2 = run_cli("check", str(missing))
            self.assertEqual(proc2.returncode, 1)
            self.assertIn("E_MISSING", proc2.stdout)

    def test_check_max_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "big.mw"
            path.write_text(PACKETS["SYNC"], encoding="utf-8")
            proc = run_cli("check", str(path), "--max-bytes", "10")
            self.assertEqual(proc.returncode, 1)
            self.assertIn("E_SIZE", proc.stdout)

    def test_check_ref_traversal_with_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "root"
            root.mkdir()
            (Path(tmp) / "secret.txt").write_text("x", encoding="utf-8")
            path = Path(tmp) / "ref.mw"
            path.write_text(
                "@H v1 sub:a->orch #t1 OK ^2 ~min\n"
                "sum: ok\n"
                "ref: @file:../secret.txt\n",
                encoding="utf-8",
            )
            proc = run_cli("check", str(path), "--root", str(root))
            self.assertEqual(proc.returncode, 1)
            self.assertIn("E_REF", proc.stdout)

    def test_check_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bad.mw"
            path.write_text("@H broken\n", encoding="utf-8")
            proc = run_cli("check", str(path), "--json")
            self.assertEqual(proc.returncode, 1)
            data = json.loads(proc.stdout)
            self.assertEqual(data["file"], str(path))
            self.assertFalse(data["ok"])
            self.assertEqual(data["errors"][0]["code"], "E_HEADER")
            self.assertEqual(data["errors"][0]["line"], 1)

    def test_fmt_normalizes(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "messy.mw"
            path.write_text(
                "\n\n"
                "@H   v1   orch->sub:a   #t1   TASK   ^2   ~std\n"
                "out: ok\n"
                "goal: tidy\n"
                "\n",
                encoding="utf-8",
            )
            proc = run_cli("fmt", str(path))
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertTrue(proc.stdout.endswith("\n"))
            lines = proc.stdout.splitlines()
            self.assertEqual(lines[0], "@H v1 orch->sub:a #t1 TASK ^2 ~std")
            self.assertLess(
                lines.index("goal: tidy"), lines.index("out: ok")
            )
            reparsed = parse(proc.stdout)
            self.assertTrue(reparsed.ok, reparsed.errors)

    def test_fmt_rejects_invalid_packet(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bad.mw"
            path.write_text("just prose with no header\n", encoding="utf-8")
            proc = run_cli("fmt", str(path))
            self.assertEqual(proc.returncode, 1)

    def test_cli_allow_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "env.mw"
            path.write_text(
                "@H v1 sub:a->orch #t1 NEED ^1 ~min\n"
                "sum: blocked\n"
                "ask: q\n"
                "ref: @env:PATH\n",
                encoding="utf-8",
            )
            # Without --allow-env, env refs are not enforced by the CLI.
            proc = run_cli("check", str(path))
            self.assertEqual(proc.returncode, 0, proc.stdout)
            # With an allowlist that lacks PATH, it is refused.
            proc2 = run_cli("check", str(path), "--allow-env", "OTHER_VAR")
            self.assertEqual(proc2.returncode, 1)
            self.assertIn("E_REF", proc2.stdout)



class TestDirectionModes(unittest.TestCase):
    H2M = (
        "@H u->hermes #t88 TASK ^2 ~std h>m\n"
        "!u[ang:0,irr:0,sat:92,frz:15]\n"
        "sig: warm\n"
        "quote: о, молодец, то что надо, спассибо\n"
        "goal: confirm result matches expectation\n"
        "tone: confirm_keep_direction\n"
        "out: ack 1line\n"
    )

    def test_h2m_valid_and_scales_parsed(self):
        r = parse(self.H2M)
        self.assertTrue(r.ok, r.errors)
        self.assertEqual(r.packet.header.dir_mode, "h>m")
        self.assertEqual(
            r.packet.human, {"ang": 0, "irr": 0, "sat": 92, "frz": 15}
        )

    def test_h2m_roundtrip(self):
        r = parse(self.H2M)
        out = serialize(r.packet)
        self.assertIn(" h>m\n", out)
        self.assertIn(" h>m\n!u[ang:0,irr:0,sat:92,frz:15]\n", out)
        r2 = parse(out)
        self.assertTrue(r2.ok, r2.errors)
        self.assertEqual(r2.packet.header.dir_mode, "h>m")
        self.assertEqual(r2.packet.human, r.packet.human)
        self.assertEqual(r2.packet.fields.get("quote"), "о, молодец, то что надо, спассибо")

    def test_h2m_requires_quote(self):
        text = "@H u->hermes #t1 TASK ^2 ~min h>m\nout: x\n"
        r = parse(text)
        self.assertFalse(r.ok)
        self.assertTrue(has_code(r.errors, E_MISSING), r.errors)

    def test_human_fields_forbidden_outside_h2m(self):
        for extra in ("quote: hi\n", "sig: warm\n", "read: angry\n", "tone: no_fluff\n", "!u[sat:5]\n"):
            text = "@H orch->sub:a #t1 TASK ^2 ~min m>m\n" + extra + "out: x\n"
            r = parse(text)
            self.assertFalse(r.ok, (extra, r.errors))
            self.assertTrue(has_code(r.errors, E_MODE), (extra, r.errors))

    def test_bad_direction_mode_token(self):
        r = parse("@H u->hermes #t1 TASK ^2 ~std x>y\nout: x\n")
        self.assertFalse(r.ok)
        self.assertTrue(has_code(r.errors, E_MODE), r.errors)

    def test_legacy_header_without_dir_mode_is_mm(self):
        r = parse("@H orch->sub:a #t1 TASK ^2 ~min\nout: x\n")
        self.assertTrue(r.ok, r.errors)
        self.assertEqual(r.packet.header.dir_mode, "")

    def test_m2h_and_m2m_valid(self):
        r = parse("@H hermes->u #t9 OK ^2 ~min m>h\nsum: done\n")
        self.assertTrue(r.ok, r.errors)
        self.assertEqual(r.packet.header.dir_mode, "m>h")
        r2 = parse("@H sub:a->orch #t9 OK ^1 ~min m>m\nsum: done\n")
        self.assertTrue(r2.ok, r2.errors)
        self.assertEqual(r2.packet.header.dir_mode, "m>m")

    def test_bad_u_block_and_signal(self):
        H = "@H u->hermes #t1 TASK ^2 ~min h>m\n"
        cases = [
            H + "!u[sat:101]\nquote: q\nout: x\n",
            H + "!u[joy:10]\nquote: q\nout: x\n",
            H + "!u[sat:10,sat:20]\nquote: q\nout: x\n",
            H + "!u[sat:]\nquote: q\nout: x\n",
            H + "!u[sat\nquote: q\nout: x\n",
            H + "!u[sat:5]\nsig: hack\nquote: q\nout: x\n",
        ]
        for text in cases:
            r = parse(text)
            self.assertFalse(r.ok, (text, r.errors))
            self.assertTrue(has_code(r.errors, E_U), (text, r.errors))

    def test_quote_too_long(self):
        text = "@H u->hermes #t1 TASK ^2 ~min h>m\nquote: " + ("a" * 241) + "\nout: x\n"
        r = parse(text)
        self.assertFalse(r.ok)
        self.assertTrue(has_code(r.errors, E_U), r.errors)


if __name__ == "__main__":
    unittest.main()
