"""Conformance tests for MW v1.3.0 single-line wire format (SPEC.md)."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from microwire import (
    E_BUDGET,
    E_MISSING,
    E_PARSE,
    E_SCHEMA,
    E_STALE,
    WireHeader,
    WirePacket,
    WireTable,
    apply_deltas,
    check_stale,
    make_err_packet,
    parse,
    serialize,
)

ROOT = Path(__file__).resolve().parent.parent

HDR = "@H=1|f=orch|t=sub:a|id=t1|op={op}|p=2|m=std|d=m>m"


def strip_eol(text: str) -> str:
    """Strip at most one final line terminator (file/CLI transport only)."""

    if text.endswith("\r\n"):
        return text[:-2]
    if text.endswith("\n") or text.endswith("\r"):
        return text[:-1]
    return text


def hdr(op: str = "TASK", **overrides: str) -> str:
    fields = {
        "f": "orch",
        "t": "sub:a",
        "id": "t1",
        "op": op,
        "p": "2",
        "m": "std",
        "d": "m>m",
    }
    fields.update(overrides)
    return "@H=1|" + "|".join("{0}={1}".format(k, v) for k, v in fields.items())


def assert_error(test: unittest.TestCase, text: str, code: str, **kwargs):
    result = parse(text, **kwargs)
    test.assertFalse(result.ok, (code, result.errors))
    test.assertTrue(
        any(issue.startswith(code + ":") for issue in result.errors),
        (code, result.errors),
    )
    test.assertIsNotNone(result.err_packet)
    test.assertEqual(result.err_packet.header.op, "ERR")
    test.assertEqual(result.err_packet.fields.get("err"), code)
    test.assertNotIn("goal", result.err_packet.fields)
    return result


def assert_ok(test: unittest.TestCase, text: str, **kwargs) -> WirePacket:
    result = parse(text, **kwargs)
    test.assertTrue(result.ok, result.errors)
    assert result.packet is not None
    return result.packet


class TestSpecExemplar(unittest.TestCase):
    def _exemplar(self) -> str:
        lines = (ROOT / "docs" / "SPEC.md").read_text(encoding="utf-8").splitlines()
        for line in lines:
            if line.startswith("@H=1|f=arch|t=coder|id=mw_v121_spec_check_1"):
                return line
        self.fail("v1.3.0 exemplar not found in docs/SPEC.md")

    def test_spec_section7_exemplar_parses_and_round_trips(self):
        line = self._exemplar()
        packet = assert_ok(self, line)
        self.assertEqual(packet.header.from_, "arch")
        self.assertEqual(packet.header.to, "coder")
        self.assertEqual(packet.header.task_id, "mw_v121_spec_check_1")
        self.assertEqual(packet.header.op, "TASK")
        self.assertEqual(packet.header.priority, 3)
        self.assertEqual(packet.header.mode, "std")
        self.assertEqual(packet.header.dir_mode, "m>m")
        self.assertEqual(packet.fields["spec_ver"], "1.3.0")
        self.assertIn("err_codes=E_PARSE,E_SCHEMA,E_MISSING", packet.fields["must"])
        self.assertIn('tag_if(unverified,partial,unknown)="unverified"', packet.fields["must"])
        self.assertEqual(packet.fields["no"].split(";")[0], "any")
        self.assertEqual(packet.fields["max"], "1400t")

        self.assertEqual(len(packet.tables), 1)
        table = packet.tables[0]
        self.assertEqual(table.name, "reqs")
        self.assertEqual(table.columns, ["id", "prio", "spec"])
        self.assertEqual([row[0] for row in table.rows], ["R01", "R02", "R03", "R04", "R05"])
        self.assertIn("E_MISSING", table.rows[1][2])
        self.assertIn("support doubling quotes", table.rows[4][2])

        formatted = serialize(packet)
        self.assertEqual(len(formatted.splitlines()), 1)
        self.assertTrue(formatted.endswith("\n"))
        reparsed = assert_ok(self, strip_eol(formatted))
        self.assertEqual(reparsed.fields, packet.fields)
        self.assertEqual(reparsed.tables, packet.tables)
        self.assertEqual(serialize(reparsed), formatted)

    def test_formatted_exemplar_passes_cli_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "exemplar.mw"
            path.write_text(self._exemplar(), encoding="utf-8")
            proc = run_cli("check", str(path))
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)


class TestPositiveWireFormat(unittest.TestCase):
    def test_all_operators(self):
        cases = {
            "TASK": hdr("TASK") + "|goal=g",
            "CTX": hdr("CTX") + "|sum=x|in=@file:ctx.md",
            "ABORT": hdr("ABORT") + "|sum=x",
            "OK": hdr("OK") + "|sum=done",
            "ERR": hdr("ERR", f="sub:a", t="orch") + "|err=E_SCHEMA|msg=bad",
            "NEED": hdr("NEED") + "|sum=x|ask=y",
            "ASK": hdr("ASK") + "|ask=q",
            "SYNC": hdr("SYNC") + "|sum=x",
        }
        for op, text in cases.items():
            with self.subTest(op=op):
                packet = assert_ok(self, text)
                self.assertEqual(packet.header.op, op)
                self.assertEqual(serialize(packet).count("\n"), 1)

    def test_quoted_values_and_escapes(self):
        text = (
            hdr("TASK", d="m>m")
            + '|goal="say ""hi"" and ""yo"""'
            + '|out="a|b,c//d"'
        )
        packet = assert_ok(self, text)
        self.assertEqual(packet.fields["goal"], 'say "hi" and "yo"')
        self.assertEqual(packet.fields["out"], "a|b,c//d")
        # Round-trip: serializer doubles quotes and leaves backslash alone.
        formatted = serialize(packet)
        self.assertIn('|goal="say ""hi"" and ""yo"""', formatted)
        self.assertIn('|out="a|b,c//d"', formatted)

    def test_double_quote_escape_only(self):
        packet = assert_ok(self, hdr("TASK") + '|goal=' + '"' * 4)
        self.assertEqual(packet.fields["goal"], '"')
        packet = assert_ok(self, hdr("TASK") + '|goal="""quoted"""')
        self.assertEqual(packet.fields["goal"], '"quoted"')
        # Backslash is an ordinary character and does not escape a quote.
        packet = assert_ok(self, hdr("TASK") + '|goal="a\\"')
        self.assertEqual(packet.fields["goal"], "a\\")
        # `\"` no longer escapes: the quote closes the value, trailing chars fail.
        assert_error(self, hdr("TASK") + '|goal="a\\"b"', E_PARSE)
        assert_error(self, hdr("TASK") + '|goal="a\\""', E_PARSE)
        self.assertFalse(parse(hdr("TASK") + '|goal="a\\"').errors)

    def test_quoted_pipe_valid_unquoted_pipe_e_parse(self):
        packet = assert_ok(self, hdr("TASK") + '|goal=g|out="a|b"')
        self.assertEqual(packet.fields["out"], "a|b")
        result = assert_error(self, hdr("TASK") + "|goal=g|out=a|b", E_PARSE)
        self.assertTrue(
            any("malformed field segment" in issue for issue in result.errors),
            result.errors,
        )

    def test_table_column_types_and_deltas(self):
        text = (
            hdr("CTX")
            + "|in=@file:ctx.md|goal=g|@tbl=reqs(id,prio:enum(P0|P1|P2),n:num,ok:bool,note)"
            '//R01,P0,1,true,"a,b"//R02,P1,2,false,"x//y"'
            "//+R03,P2,3,true,plain"
            "//~R02.n=9"
            "//~R02.ok=true"
            "//-R01"
        )
        packet = assert_ok(self, text)
        table = packet.tables[0]
        self.assertEqual(table.columns, ["id", "prio", "n", "ok", "note"])
        self.assertEqual(table.column_types, ["str", "enum(P0|P1|P2)", "num", "bool", "str"])
        self.assertEqual(table.rows, [["R02", "P1", "9", "true", "x//y"], ["R03", "P2", "3", "true", "plain"]])
        self.assertEqual(
            table.deltas,
            ["+R03,P2,3,true,plain", "~R02.n=9", "~R02.ok=true", "-R01"],
        )
        reparsed = assert_ok(self, strip_eol(serialize(packet)))
        rt_table = reparsed.tables[0]
        self.assertEqual(rt_table.columns, table.columns)
        self.assertEqual(rt_table.column_types, table.column_types)
        self.assertEqual(rt_table.rows, table.rows)

    def test_table_row_with_quotes_and_separators(self):
        text = (
            hdr("CTX")
            + "|in=@file:ctx.md|goal=g|@tbl=t(id,text)//R1,"
            + '"say ""hi"" and ""yo"", a|b//c"'
        )
        table = assert_ok(self, text).tables[0]
        self.assertEqual(table.rows, [["R1", 'say "hi" and "yo", a|b//c']])

    def test_deltas_apply_immutably(self):
        base_packet = assert_ok(
            self,
            hdr("CTX") + '|in=@file:ctx.md|goal=g|@tbl=t(id,status:enum(open|done),n:num)//R1,open,1',
        )
        base = base_packet.tables[0]
        before_rows = [list(row) for row in base.rows]
        base_tables = {"t": base}
        delta = assert_ok(
            self,
            hdr("SYNC")
            + '|sum=s|@tbl=t//+R2,done,2//~R1.status=done//~R1.n=5//-R2',
            base_tables=base_tables,
        )
        updated = delta.tables[0]
        self.assertEqual(updated.rows, [["R1", "done", "5"]])
        self.assertEqual(updated.deltas, ["+R2,done,2", "~R1.status=done", "~R1.n=5", "-R2"])
        # Original table and its row lists are untouched.
        self.assertEqual(base.rows, before_rows)
        self.assertEqual(base.deltas, [])

    def test_apply_deltas_returns_new_table(self):
        base = WireTable(name="t", columns=["id", "v"], rows=[["R1", "a"]], column_types=["str", "str"])
        updated = apply_deltas(base, ["+R2,b", "~R1.v=c"])
        self.assertEqual(base.rows, [["R1", "a"]])
        self.assertIsNot(updated, base)
        self.assertEqual(updated.rows, [["R1", "c"], ["R2", "b"]])

    def test_strictness_flags_and_compat_h2m_fields(self):
        strict = (
            hdr("TASK")
            + "|goal=g|only_input_data=1|in=@file:README.md|no=outside_ctx"
            + "|on_invalid=return_ERR_only|swap_from_to_on_err=1"
            + "|quote_escape=double_only|immutable_deltas=1"
            + "|stop=on_ambiguity|ttl=600s"
            + '|tag_if(unverified,partial,unknown)="unverified"'
        )
        packet = assert_ok(self, strict)
        self.assertEqual(packet.fields["only_input_data"], "1")
        self.assertEqual(packet.fields["quote_escape"], "double_only")
        self.assertEqual(packet.fields["tag_if(unverified,partial,unknown)"], "unverified")
        # tag_if options are comma-separated.
        assert_ok(self, hdr("TASK") + '|goal=g|tag_if(a,b,c)="a"')
        assert_error(self, hdr("TASK") + "|goal=g|quote_escape=single_only", E_SCHEMA)

        h2m = (
            hdr("TASK", d="h>m")
            + '|goal=g|read=neutral|tone="ang:0,irr:0,sat:60,frz:0,urg:20"|sig="typo,warm"|quote="q"'
        )
        h_packet = assert_ok(self, h2m)
        self.assertEqual(h_packet.header.dir_mode, "h>m")
        self.assertEqual(h_packet.fields["tone"], "ang:0,irr:0,sat:60,frz:0,urg:20")

    def test_budget_within_limit_passes(self):
        packet = assert_ok(self, hdr("TASK") + "|goal=g|max=100t")
        self.assertEqual(packet.fields["max"], "100t")

    def test_stale_check_clean_packet(self):
        packet = assert_ok(self, hdr("TASK") + "|goal=g|ctx=c1|ctx_id=c1|ttl=60s")
        self.assertEqual(check_stale(packet), [])

    def test_stale_check_sync_delta_schema_branch(self):
        base = WireTable(
            name="reqs",
            columns=["id", "spec"],
            rows=[["R01", "a"]],
            column_types=["str", "str"],
        )
        header = WireHeader(
            from_="orch",
            to="sub:a",
            task_id="t1",
            op="SYNC",
            priority=2,
            mode="std",
            dir_mode="m>m",
        )
        synced = WirePacket(
            header=header,
            tables=[
                WireTable(
                    name="reqs",
                    columns=["id", "spec"],
                    rows=[["R01", "a"]],
                    column_types=["str", "str"],
                    deltas=["+R02,b"],
                )
            ],
        )
        self.assertEqual(check_stale(synced, base_tables={"reqs": base}), [])
        self.assertTrue(
            any(issue.startswith(E_STALE + ":") for issue in check_stale(synced)),
            check_stale(synced),
        )

        unknown = WirePacket(
            header=header,
            tables=[
                WireTable(
                    name="unknown",
                    columns=[],
                    rows=[],
                    column_types=[],
                    deltas=["+R01,a"],
                )
            ],
        )
        self.assertTrue(
            any(issue.startswith(E_STALE + ":") for issue in check_stale(unknown))
        )


class TestErrorCodes(unittest.TestCase):
    def test_e_parse_newline_forbidden(self):
        assert_error(self, hdr("TASK") + "|goal=g\n|out=x\n", E_PARSE)
        assert_error(self, hdr("TASK") + "|goal=g|out=x\r\ny", E_PARSE)
        assert_error(self, hdr("TASK") + "|goal=g|out=x\n\n", E_PARSE)
        assert_ok(self, hdr("TASK") + "|goal=g")

    def test_e_parse_trailing_newline_rejected(self):
        # parse() accepts only the packet line; any trailing terminator is E_PARSE.
        for suffix in ("\n", "\r\n", "\r"):
            with self.subTest(suffix=repr(suffix)):
                assert_error(self, hdr("TASK") + "|goal=g" + suffix, E_PARSE)

    def test_e_parse_unclosed_quote(self):
        assert_error(self, hdr("TASK") + '|goal="unclosed', E_PARSE)
        assert_error(self, hdr("TASK") + '|goal=g|@tbl=t(a,b)//R1,"x', E_PARSE)

    def test_e_parse_spaces_outside_quotes(self):
        assert_error(self, hdr("TASK") + "|goal=two words", E_PARSE)
        assert_error(self, hdr("TASK") + "|goal=g | out=x", E_PARSE)
        assert_error(self, hdr("TASK") + " |goal=g", E_PARSE)

    def test_e_parse_broken_header(self):
        for text in (
            "@H=2|f=orch|t=sub:a|id=t1|op=TASK|p=2|m=std|d=m>m|goal=g",
            "f=orch|t=sub:a|id=t1|op=TASK|p=2|m=std|d=m>m|goal=g",
            "@H=1|t=sub:a|f=orch|id=t1|op=TASK|p=2|m=std|d=m>m|goal=g",
            hdr("TASK", p="4") + "|goal=g",
            hdr("TASK", m="turbo") + "|goal=g",
            hdr("TASK", d="sideways") + "|goal=g",
            hdr("NOPE") + "|goal=g",
            hdr("TASK", id="bad id") + "|goal=g",
            "@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=2|m=std|d=m>m|goal=g|@tbl=",
        ):
            with self.subTest(text=text):
                assert_error(self, text, E_PARSE)

    def test_e_parse_bad_field_or_delimiter(self):
        assert_error(self, hdr("TASK") + "|goal=g|@tbl=t(a,b)//~R01", E_PARSE)
        assert_error(self, hdr("TASK") + "|goal=g|@tbl=t(a,b)//~R01.a", E_PARSE)
        assert_error(self, hdr("TASK") + "|goal=g|@tbl=1bad(a)//R1", E_PARSE)
        assert_error(self, hdr("TASK") + "|goal=g|@tbl=t(a,b)//R1,x|y", E_PARSE)
        assert_error(self, hdr("TASK") + "|goal=g|@tbl=t(a)//R1,", E_SCHEMA)

    def test_e_schema_row_column_count_and_types(self):
        assert_error(self, hdr("CTX") + "|goal=g|@tbl=t(a,b)//R1", E_SCHEMA)
        assert_error(self, hdr("CTX") + "|goal=g|@tbl=t(a,b)//R1,x,y", E_SCHEMA)
        assert_error(self, hdr("CTX") + "|goal=g|@tbl=t(a,b:num)//R1,abc", E_SCHEMA)
        assert_error(self, hdr("CTX") + "|goal=g|@tbl=t(a,b:bool)//R1,yes", E_SCHEMA)
        assert_error(self, hdr("CTX") + "|goal=g|@tbl=t(a,b:enum(A|B))//R1,C", E_SCHEMA)
        assert_error(self, hdr("CTX") + "|goal=g|@tbl=t(a)//R1//R1", E_SCHEMA)

    def test_e_schema_unknown_row_or_column_in_delta(self):
        base = hdr("CTX") + "|goal=g|@tbl=t(id,status)//R1,ok//"
        assert_error(self, base + "~R9.status=bad", E_SCHEMA)
        assert_error(self, base + "~R1.nope=bad", E_SCHEMA)
        assert_error(self, base + "-R9", E_SCHEMA)
        assert_error(self, base + "+R2", E_SCHEMA)
        assert_error(self, base + "+R1,dup", E_SCHEMA)

    def test_e_schema_schema_and_field_rules(self):
        cases = [
            hdr("CTX") + "|goal=g|@tbl=t//R1",
            hdr("TASK") + "|goal=g|goal=g2",
            hdr("TASK") + "|goal=g|ctx=1bad",
            hdr("TASK") + "|goal=g|ttl=soon",
            hdr("TASK") + "|goal=g|max=many",
            hdr("TASK") + "|goal=g|spec_ver=1.0.0",
            hdr("TASK") + "|goal=g|only_input_data=yes",
            hdr("TASK") + "|goal=g|on_invalid=ignore",
            hdr("TASK") + "|goal=g|stop=never",
            hdr("TASK") + "|goal=g|read=neutral",
            hdr("TASK") + "|goal=g|tag_if(unverified)=",
            hdr("ERR", f="sub:a", t="orch") + "|err=NOPE|msg=x",
            hdr("ERR", f="sub:a", t="orch") + "|err=E_SCHEMA|msg=x|goal=g",
            hdr("CTX") + "|goal=g|@tbl=t(a:weird)//R1",
            hdr("CTX") + "|goal=g|@tbl=t(a)//R1//",
        ]
        for text in cases:
            with self.subTest(text=text):
                assert_error(self, text, E_SCHEMA)

    def test_e_missing_required_fields(self):
        assert_error(self, hdr("TASK") + "|out=x", E_MISSING)
        assert_error(self, hdr("TASK") + "|only_input_data=1|goal=g", E_MISSING)
        assert_error(self, hdr("ERR", f="sub:a", t="orch") + "|msg=x", E_MISSING)
        assert_error(self, hdr("ERR", f="sub:a", t="orch") + "|err=E_SCHEMA", E_MISSING)

    def test_in_required_only_with_top_level_only_input_data(self):
        # (i) top-level only_input_data=1 without in= -> E_MISSING.
        assert_error(
            self,
            hdr("TASK") + "|goal=g|only_input_data=1",
            E_MISSING,
        )
        # (ii) top-level only_input_data=1 with in=@file:... -> OK.
        packet = assert_ok(
            self,
            hdr("TASK") + "|goal=g|only_input_data=1|in=@file:docs/SPEC.md",
            root=str(ROOT),
        )
        self.assertEqual(packet.fields["only_input_data"], "1")
        self.assertEqual(packet.fields["in"], "@file:docs/SPEC.md")
        # (iii) only_input_data=1 inside must= is not top-level (SPEC §7 exemplar) -> OK.
        assert_ok(
            self,
            hdr("TASK")
            + "|goal=g|must=strict_ts=1;only_input_data=1;on_invalid=return_ERR_only",
        )
        # (iv) top-level only_input_data=1 + @tbl= without in= -> E_MISSING (@tbl is not an input ref).
        assert_error(
            self,
            hdr("CTX") + "|goal=g|only_input_data=1|@tbl=t(a)//R1",
            E_MISSING,
        )
        # (v) ordinary TASK without in= -> OK; in= is not heuristically required by op.
        assert_ok(self, hdr("TASK") + "|goal=g")
        assert_ok(self, hdr("CTX") + "|sum=x")
        assert_ok(self, hdr("CTX") + "|goal=g|@tbl=t(a)//R1")
        assert_ok(self, hdr("CTX", d="h>m") + "|sum=x")

    def test_e_budget_max_and_channel_bytes(self):
        assert_error(self, hdr("TASK") + "|goal=g|max=1t", E_BUDGET)
        assert_error(self, hdr("TASK") + "|goal=g", E_BUDGET, max_bytes=8)

    def test_e_stale_context(self):
        assert_error(self, hdr("TASK") + "|goal=g|ctx=c1|ctx_id=c2", E_STALE)
        assert_error(self, hdr("TASK") + "|goal=g|ttl=0s", E_STALE)
        assert_error(self, hdr("TASK") + "|goal=g|ttl=0m", E_STALE)
        assert_error(
            self,
            hdr("SYNC") + "|sum=s|@tbl=reqs//+R05,a",
            E_STALE,
        )

    def test_err_packet_swaps_endpoints_and_excludes_goal(self):
        bad = "@H=1|f=alice|t=bob|id=t7|op=TASK|p=1|m=std|d=m>m|out=x"
        result = parse(bad)
        self.assertFalse(result.ok)
        packet = result.err_packet
        assert packet is not None
        self.assertEqual(packet.header.op, "ERR")
        self.assertEqual(packet.header.from_, "bob")
        self.assertEqual(packet.header.to, "alice")
        self.assertEqual(packet.header.priority, 1)
        self.assertEqual(packet.header.mode, "min")
        self.assertEqual(packet.fields["err"], E_MISSING)
        self.assertNotIn("goal", packet.fields)
        serialized = serialize(packet)
        reparsed = assert_ok(self, strip_eol(serialized))
        self.assertEqual(reparsed.header.op, "ERR")
        self.assertEqual(reparsed.header.from_, "bob")
        self.assertEqual(reparsed.header.to, "alice")

    def test_make_err_packet_from_valid_packet(self):
        valid = assert_ok(self, hdr("TASK", f="orch", t="sub:a") + "|goal=g")
        err = make_err_packet(valid, code=E_SCHEMA, msg="bad schema")
        self.assertEqual(err.header.op, "ERR")
        self.assertEqual(err.header.from_, "sub:a")
        self.assertEqual(err.header.to, "orch")
        self.assertEqual(err.header.mode, "min")
        self.assertEqual(err.fields, {"err": E_SCHEMA, "msg": "bad schema"})
        assert_ok(self, strip_eol(serialize(err)))

    def test_err_packet_serializes_and_parses(self):
        result = parse(hdr("TASK") + "|out=x")
        self.assertFalse(result.ok)
        assert result.err_packet is not None
        text = serialize(result.err_packet)
        self.assertEqual(text.count("\n"), 1)
        packet = assert_ok(self, strip_eol(text))
        self.assertEqual(packet.header.op, "ERR")
        self.assertEqual(packet.fields["err"], E_MISSING)


class TestCliV121(unittest.TestCase):
    def _write(self, directory: Path, name: str, text: str) -> Path:
        path = directory / name
        path.write_text(text, encoding="utf-8")
        return path

    def test_check_exit_codes_and_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            good = self._write(d, "good.mw", hdr("TASK") + "|goal=g\n")
            bad = self._write(d, "bad.mw", hdr("TASK") + "|out=x\n")
            ok_proc = run_cli("check", str(good))
            self.assertEqual(ok_proc.returncode, 0, ok_proc.stdout + ok_proc.stderr)
            self.assertEqual(ok_proc.stdout, "")

            bad_proc = run_cli("check", str(bad))
            self.assertEqual(bad_proc.returncode, 1)
            self.assertIn("E_MISSING", bad_proc.stdout)

            json_proc = run_cli("check", "--json", str(bad))
            self.assertEqual(json_proc.returncode, 1)
            payload = json.loads(json_proc.stdout)
            self.assertFalse(payload["ok"])
            self.assertEqual(payload["errors"][0]["code"], E_MISSING)

            budget_proc = run_cli("check", "--max-bytes", "8", str(good))
            self.assertEqual(budget_proc.returncode, 1)
            self.assertIn(E_BUDGET, budget_proc.stdout)

            double = self._write(d, "double.mw", hdr("TASK") + "|goal=g\n\n")
            double_proc = run_cli("check", str(double))
            self.assertEqual(double_proc.returncode, 1)
            self.assertIn(E_PARSE, double_proc.stdout)

    def test_fmt_prints_canonical_single_line_and_fails_invalid(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            # Fields out of canonical order; serializer must normalize.
            raw = (
                "@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=2|m=std|d=m>m|"
                "out=x|goal=g\n"
            )
            good = self._write(d, "messy.mw", raw)
            proc = run_cli("fmt", str(good))
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(proc.stdout.count("\n"), 1)
            self.assertTrue(proc.stdout.startswith("@H=1|f=orch|t=sub:a|id=t1|op=TASK|p=2|m=std|d=m>m|goal=g|out=x"))
            self.assertTrue(parse(strip_eol(proc.stdout)).ok)

            bad = self._write(d, "bad.mw", hdr("TASK") + "|out=x\n")
            bad_proc = run_cli("fmt", str(bad))
            self.assertEqual(bad_proc.returncode, 1)
            self.assertEqual(bad_proc.stdout, "")
            self.assertIn("E_MISSING", bad_proc.stderr)


def run_cli(*args: str):
    return subprocess.run(
        [sys.executable, "-m", "microwire", *args],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
    )


if __name__ == "__main__":
    unittest.main()
