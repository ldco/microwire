#!/usr/bin/env python3
"""Token benchmark: Microwire vs JSON vs prose (docs/BENCH.md).

Embedded scenarios S1-S7 match ``docs/BENCH.md``:

* S1-S4 — machine packets (TASK / OK with ``@tbl`` / ASK / NEED) with terse
  telegraphic English prose;
* S5-S6 — ``h>m``: raw human text vs the transpiler packet;
* S7 — the S1 TASK written as a realistic polite Russian prompt, measured
  against the same Microwire S1 packet.

Tokenizers are optional:

* ``tiktoken`` (``cl100k_base`` and ``o200k_base``) when the module is
  installed; missing tiktoken simply drops those columns with a clear note;
* ollama (``qwen2.5:0.5b`` via ``/api/generate``, ``prompt_eval_count``) when
  the server is reachable; ``--no-ollama`` disables it.

Usage::

    python3 tools/bench_tokens.py --list
    python3 tools/bench_tokens.py --no-ollama
    python3 tools/bench_tokens.py --json
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

DEFAULT_HOST = "http://127.0.0.1:11434"
DEFAULT_MODEL = "qwen2.5:0.5b"
TOKENIZER_ORDER = ("qwen2.5", "cl100k", "o200k")

try:  # optional dependency; the script must run without it
    import tiktoken  # type: ignore
except Exception:  # pragma: no cover - depends on the environment
    tiktoken = None  # type: ignore

_S1_MW = (
    "@H v1 orch->sub:auth #t14.1 TASK ^1 ~min\n"
    "in: @file:src/auth.ts#L1-120\n"
    "goal: fix token exp validation\n"
    "out: diff + 1line root\n"
    "no: full rewrite"
)

_S2_JSON = (
    '{"from":"sub:lint","to":"orch","id":"t15","op":"OK","prio":2,"mode":"min",'
    '"sum":"2 errors, 1 warn","ref":"@art:lint_report_42",'
    '"rows":[{"file":"a.ts","line":12,"sev":"E","msg":"unused_var"},'
    '{"file":"b.ts","line":88,"sev":"E","msg":"null_deref"},'
    '{"file":"c.ts","line":4,"sev":"W","msg":"any_type"}]}'
)


def _pretty_json(compact: str) -> str:
    return json.dumps(json.loads(compact), indent=2, ensure_ascii=False)


# Scenario order follows docs/BENCH.md: S1, S2, S3, S4, S7, S5, S6.
SCENARIOS: Dict[str, Dict[str, str]] = {
    "S1 TASK субагенту (EN)": {
        "prose": (
            "Orchestrator asks the auth subagent to fix token expiry validation "
            "in src/auth.ts (lines 1-120). Return a diff plus one line with the "
            "root cause. Do not rewrite the whole file."
        ),
        "json": (
            '{"from":"orch","to":"sub:auth","id":"t14.1","op":"TASK","prio":1,'
            '"mode":"min","in":"@file:src/auth.ts#L1-120",'
            '"goal":"fix token exp validation","out":"diff + 1line root",'
            '"no":"full rewrite"}'
        ),
        "mw": _S1_MW,
    },
    "S2 OK с таблицей": {
        "prose": (
            "Lint report on 3 files: a.ts line 12 error unused_var; b.ts line 88 "
            "error null_deref; c.ts line 4 warning any_type. Summary: 2 errors, "
            "1 warning. Lint report artifact id lint_report_42."
        ),
        "json": _S2_JSON,
        "pretty-json": _pretty_json(_S2_JSON),
        "mw": (
            "@H v1 sub:lint->orch #t15 OK ^2 ~min\n"
            "sum: 2 errors, 1 warn\n"
            "ref: @art:lint_report_42\n"
            "@tbl[lint:f,l,sev,msg]\n"
            "a.ts,12,E,unused_var\n"
            "b.ts,88,E,null_deref\n"
            "c.ts,4,W,any_type"
        ),
    },
    "S3 ASK внешнему юристу": {
        "prose": (
            "Orchestrator asks the external legal agent to check "
            "policy_draft_v2 (text, 4 pages) for the presence of the 152-FZ "
            "consent clause. Return status ok or miss plus the exact missing "
            "fields. Answer within 120 tokens."
        ),
        "json": (
            '{"from":"orch","to":"ext:legal","id":"t14.2","op":"ASK","prio":2,'
            '"mode":"std","in":"@art:policy_draft_v2 (text, 4p)",'
            '"goal":"check 152-fz consent clause presence",'
            '"out":"status(ok|miss) + exact missing fields","max":"120 tok"}'
        ),
        "mw": (
            "@H v1 orch->ext:legal #t14.2 ASK ^2 ~std\n"
            "in: @art:policy_draft_v2 (text, 4p)\n"
            "goal: check 152-fz consent clause presence\n"
            "out: status(ok|miss) + exact missing fields\n"
            "max: 120 tok"
        ),
    },
    "S4 NEED блокер": {
        "prose": (
            "Subagent reports to the orchestrator that it cannot continue "
            "because the API key for the billing service is missing. It needs "
            "the key or approval of mock mode."
        ),
        "json": (
            '{"from":"sub:billing","to":"orch","id":"t16","op":"NEED","prio":1,'
            '"mode":"min","ask":"missing API key for billing service; provide '
            'key or approve mock mode"}'
        ),
        "mw": (
            "@H v1 sub:billing->orch #t16 NEED ^1 ~min\n"
            "ask: missing API key for billing service; provide key or approve "
            "mock mode"
        ),
    },
    "S7 TASK реальный RU-промпт (вежливый)": {
        "prose": (
            "Здравствуйте! Помоги исправить валидацию срока действия токена в "
            "файле src/auth.ts (строки 1–120). Пожалуйста, пришли дифф и одну "
            "строку с описанием причины. Весь файл переписывать не нужно, "
            "только точечное исправление."
        ),
        "mw": _S1_MW,
    },
    "S5 h>m нейтральное (RU)": {
        "prose": "сделай отчёт по продажам за неделю",
        "mw": (
            "@H u->hermes #t5 TASK ^2 ~std h>m\n"
            "!u[ang:0,irr:0,sat:0,frz:0,urg:0]\n"
            "goal: prepare weekly sales report\n"
            "out: report\n"
            "read: neutral"
        ),
    },
    "S6 h>m злое (RU)": {
        "prose": (
            "Блядь ну что это за пиздец!!! Доделай уже наконец !!!!!! "
            "Ааааааа!!!!! Блядь!!!!"
        ),
        "mw": (
            "@H u->hermes #t3 TASK ^2 ~std h>m\n"
            "!u[ang:87,irr:25,sat:0,frz:100,urg:43]\n"
            "sig: prof,typo,burst\n"
            "goal: finish it now\n"
            "out: ack\n"
            "read: angry\n"
            "tone: calm,action_first"
        ),
    },
}


class OllamaTokenizer:
    """Count tokens with ollama's ``prompt_eval_count`` (qwen tokenizer)."""

    def __init__(self, host: str, model: str, timeout: float = 30.0) -> None:
        self.host = str(host).rstrip("/")
        self.model = model
        self.timeout = timeout
        self.disabled = False
        self.error: Optional[str] = None

    def count(self, text: str) -> Optional[int]:
        if self.disabled:
            return None
        body = json.dumps(
            {
                "model": self.model,
                "prompt": text,
                "stream": False,
                "options": {"num_predict": 1, "temperature": 0},
            }
        ).encode("utf-8")
        request = urllib.request.Request(
            self.host + "/api/generate",
            data=body,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as resp:
                payload = json.loads(resp.read().decode("utf-8", errors="replace"))
        except Exception as exc:  # network/timeout/HTTP -> disable the column
            self.disabled = True
            self.error = str(exc)
            return None
        value = payload.get("prompt_eval_count")
        if not isinstance(value, int):
            self.disabled = True
            self.error = "ollama response has no prompt_eval_count"
            return None
        return value


def _load_tiktoken() -> Optional[Dict[str, Any]]:
    if tiktoken is None:
        return None
    try:
        return {
            "cl100k": tiktoken.get_encoding("cl100k_base"),
            "o200k": tiktoken.get_encoding("o200k_base"),
        }
    except Exception:
        return None


def measure(
    scenarios: Dict[str, Dict[str, str]],
    *,
    use_ollama: bool,
    host: str = DEFAULT_HOST,
    model: str = DEFAULT_MODEL,
    timeout: float = 30.0,
) -> Tuple[Dict[str, Dict[str, Any]], List[str], List[str], Optional[str]]:
    """Return ``(results, columns, notes, ollama_error)``."""

    notes: List[str] = []
    encoders = _load_tiktoken()
    if encoders is None:
        notes.append(
            "tiktoken not installed (or encodings unavailable): "
            "cl100k/o200k columns skipped"
        )
    ollama = OllamaTokenizer(host, model, timeout) if use_ollama else None
    if not use_ollama:
        notes.append("ollama disabled with --no-ollama: qwen2.5 column skipped")

    results: Dict[str, Dict[str, Any]] = {}
    tokens_present: set = set()
    for name, forms in scenarios.items():
        results[name] = {}
        for form, text in forms.items():
            entry: Dict[str, Any] = {"chars": len(text), "tokens": {}}
            if encoders is not None:
                for enc_name, encoder in encoders.items():
                    entry["tokens"][enc_name] = len(encoder.encode(text))
            if ollama is not None:
                value = ollama.count(text)
                if value is not None:
                    entry["tokens"]["qwen2.5"] = value
            tokens_present.update(entry["tokens"])
            results[name][form] = entry

    ollama_error = ollama.error if ollama is not None else None
    if ollama_error:
        notes.append(
            "ollama unavailable ({0}): qwen2.5 column skipped".format(ollama_error)
        )
    columns = [name for name in TOKENIZER_ORDER if name in tokens_present]
    return results, columns, notes, ollama_error


def _savings(other: Optional[int], mw: Optional[int]) -> Optional[float]:
    """Percent saved by MW vs ``other`` (positive = MW shorter, negative = longer)."""

    if other is None or mw is None or other == 0:
        return None
    return round((other - mw) / other * 100.0, 1)


def _comparisons(
    results: Dict[str, Dict[str, Any]], columns: List[str]
) -> Dict[str, Dict[str, Dict[str, Optional[float]]]]:
    """Per-scenario ``savings_vs_json`` / ``savings_vs_prose`` per tokenizer."""

    comparisons: Dict[str, Dict[str, Dict[str, Optional[float]]]] = {}
    for name, forms in results.items():
        mw_tokens = forms.get("mw", {}).get("tokens", {})
        entry: Dict[str, Dict[str, Optional[float]]] = {}
        for other_key in ("json", "prose"):
            other_tokens = forms.get(other_key, {}).get("tokens", {})
            entry["vs_" + other_key] = {
                column: _savings(other_tokens.get(column), mw_tokens.get(column))
                for column in columns
            }
        comparisons[name] = entry
    return comparisons


def _print_table(
    results: Dict[str, Dict[str, Any]],
    columns: List[str],
    notes: List[str],
) -> None:
    for note in notes:
        print("note: " + note, file=sys.stderr)
    if not columns:
        print(
            "No tokenizer available: tiktoken is not installed and ollama is "
            "disabled or unreachable. Showing character counts only."
        )

    scenario_width = max([len("Scenario")] + [len(name) for name in results])
    form_width = max([len("Form")] + [
        len(form) for forms in results.values() for form in forms
    ])
    header = (
        "{0:<{sw}}  {1:<{fw}}  {2:>5}".format(
            "Scenario", "Form", "Chars", sw=scenario_width, fw=form_width
        )
    )
    for column in columns:
        header += "  {0:>7}".format(column)
    print(header)

    for name, forms in results.items():
        first = True
        for form, entry in forms.items():
            row = (
                "{0:<{sw}}  {1:<{fw}}  {2:>5}".format(
                    name if first else "",
                    form,
                    entry["chars"],
                    sw=scenario_width,
                    fw=form_width,
                )
            )
            for column in columns:
                value = entry["tokens"].get(column)
                row += "  {0:>7}".format("-" if value is None else value)
            print(row)
            first = False


def _print_percentages(
    comparisons: Dict[str, Dict[str, Dict[str, Optional[float]]]],
    columns: List[str],
) -> None:
    print()
    print(
        "MW vs JSON / MW vs prose (savings %; positive = MW is shorter, "
        "negative = MW is longer):"
    )
    if not columns:
        print("  Percentages unavailable: no tokenizer.")
        return
    for name, entry in comparisons.items():
        parts: List[str] = []
        for label, key in (("JSON", "vs_json"), ("prose", "vs_prose")):
            values = entry.get(key, {})
            rendered = [
                "{0} {1:+.1f}%".format(column, values[column])
                for column in columns
                if values.get(column) is not None
            ]
            if rendered:
                parts.append("vs {0}: {1}".format(label, ", ".join(rendered)))
        if parts:
            print("  {0}: {1}".format(name, "; ".join(parts)))


def _json_payload(
    results: Dict[str, Dict[str, Any]],
    columns: List[str],
    comparisons: Dict[str, Dict[str, Dict[str, Optional[float]]]],
    notes: List[str],
) -> Dict[str, Any]:
    scenarios_out: Dict[str, Any] = {}
    for name, forms in results.items():
        scenarios_out[name] = {
            "forms": forms,
            "savings_vs_json": comparisons[name]["vs_json"],
            "savings_vs_prose": comparisons[name]["vs_prose"],
        }
    return {
        "tokenizers": columns,
        "notes": notes,
        "scenarios": scenarios_out,
    }


def _cmd_list() -> int:
    print("{0} scenarios:".format(len(SCENARIOS)))
    for name in SCENARIOS:
        print("- {0}".format(name))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="bench_tokens.py",
        description=(
            "Measure Microwire token savings against JSON and prose "
            "(scenarios S1-S7 from docs/BENCH.md)."
        ),
    )
    parser.add_argument(
        "--list", action="store_true", help="list embedded scenarios and exit"
    )
    parser.add_argument(
        "--no-ollama",
        action="store_true",
        help="disable the ollama qwen2.5 tokenizer",
    )
    parser.add_argument(
        "--json", action="store_true", help="emit results as JSON"
    )
    parser.add_argument(
        "--host", default=DEFAULT_HOST, help="ollama host (default: %(default)s)"
    )
    parser.add_argument(
        "--model", default=DEFAULT_MODEL, help="ollama model (default: %(default)s)"
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=30.0,
        help="ollama request timeout in seconds (default: %(default)s)",
    )
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.list:
        return _cmd_list()

    results, columns, notes, _ollama_error = measure(
        SCENARIOS,
        use_ollama=not args.no_ollama,
        host=args.host,
        model=args.model,
        timeout=args.timeout,
    )
    comparisons = _comparisons(results, columns)
    if args.json:
        print(
            json.dumps(
                _json_payload(results, columns, comparisons, notes),
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0
    _print_table(results, columns, notes)
    _print_percentages(comparisons, columns)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
