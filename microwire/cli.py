"""Command-line interface for the Microwire engine (TZ §3.6).

Commands::

    python3 -m microwire check <file>... [--root DIR] [--max-bytes N] [--json]
    python3 -m microwire thread <file>... [--root DIR]
    python3 -m microwire fmt <file>
    python3 -m microwire transpile --from u --to hermes --id t88 [options] <file|->
    python3 -m microwire m2h <file|->          (alias: untranspile)
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .humanize import humanize
from .parser import parse
from .refs import Refs
from .serializer import serialize
from .thread import ThreadLedger
from .transpile import transpile
from .types import format_issue

_ISSUE_RE = re.compile(r"^([A-Z][A-Z0-9_]*): (.*?)(?: \[line (\d+)\])?$", re.DOTALL)


def split_issue(issue: str) -> Tuple[str, str, int]:
    """Turn ``CODE: message [line N]`` into ``(code, message, line)``."""

    match = _ISSUE_RE.match(issue)
    if not match:
        code, _, rest = issue.partition(":")
        return code.strip() or "E_UNKNOWN", rest.strip(), 1
    code = match.group(1)
    message = match.group(2)
    line = int(match.group(3)) if match.group(3) else 1
    return code, message, line


def _strip_file_terminator(text: str) -> str:
    """Strip at most one final line terminator (file transport convention)."""

    if text.endswith("\r\n"):
        return text[:-2]
    if text.endswith("\n") or text.endswith("\r"):
        return text[:-1]
    return text


def _read_text(path: str) -> str:
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        return _strip_file_terminator(fh.read())


def _result_to_json(path: str, result: Any) -> Dict[str, Any]:
    return {
        "file": path,
        "ok": bool(result.ok),
        "used_fallback": bool(result.used_fallback),
        "errors": [
            _issue_dict(issue) for issue in result.errors
        ],
        "warnings": [
            _issue_dict(issue) for issue in result.warnings
        ],
    }


def _issue_dict(issue: str) -> Dict[str, Any]:
    code, message, line = split_issue(issue)
    return {"code": code, "line": line, "message": message}


def _cmd_check(args: argparse.Namespace) -> int:
    refs: Optional[Refs] = None
    allow_env = list(args.allow_env or [])
    if args.root is not None or allow_env:
        refs = Refs(root=args.root, allow_env=allow_env)
    check_env = bool(allow_env)

    any_errors = False
    json_results: List[Dict[str, Any]] = []
    for path in args.files:
        try:
            text = _read_text(path)
        except OSError as exc:
            any_errors = True
            issue = format_issue("E_IO", "cannot read file: {0}".format(exc), 1)
            if args.json:
                json_results.append(
                    {
                        "file": path,
                        "ok": False,
                        "used_fallback": False,
                        "errors": [_issue_dict(issue)],
                        "warnings": [],
                    }
                )
            else:
                code, message, line = split_issue(issue)
                print("{0}:{1}: {2} {3}".format(path, line, code, message))
            continue

        result = parse(
            text,
            refs=refs,
            max_bytes=args.max_bytes,
            check_env=check_env,
        )
        if not result.ok:
            any_errors = True
        if args.json:
            json_results.append(_result_to_json(path, result))
            continue
        for issue in result.errors:
            code, message, line = split_issue(issue)
            print("{0}:{1}: {2} {3}".format(path, line, code, message))
        for issue in result.warnings:
            code, message, line = split_issue(issue)
            print("{0}:{1}: {2} {3}".format(path, line, code, message))

    if args.json:
        if len(json_results) == 1:
            print(json.dumps(json_results[0], ensure_ascii=False, indent=2))
        else:
            print(json.dumps(json_results, ensure_ascii=False, indent=2))

    return 1 if any_errors else 0


def _cmd_thread(args: argparse.Namespace) -> int:
    ledger = ThreadLedger()
    refs: Optional[Refs] = None
    if args.root is not None:
        refs = Refs(root=args.root)

    any_errors = False
    for path in args.files:
        try:
            text = _read_text(path)
        except OSError as exc:
            any_errors = True
            print("{0}: E_IO cannot read file: {1}".format(path, exc))
            continue

        result = parse(text, refs=refs)
        if not result.ok or result.packet is None:
            any_errors = True
            for issue in result.errors:
                code, message, line = split_issue(issue)
                print("{0}:{1}: {2} {3}".format(path, line, code, message))
            continue

        packet = result.packet
        closed_errors = ledger.errors_for(packet)
        if closed_errors:
            any_errors = True
            for issue in closed_errors:
                code, message, _ = split_issue(issue)
                print("{0}: {1} {2}".format(path, code, message))
            continue

        ledger.observe(packet)
        print("{0}: ok (#{1})".format(path, packet.header.task_id))

    return 1 if any_errors else 0


def _cmd_fmt(args: argparse.Namespace) -> int:
    try:
        text = _read_text(args.file)
    except OSError as exc:
        issue = format_issue("E_IO", "cannot read file: {0}".format(exc), 1)
        code, message, line = split_issue(issue)
        print("{0}:{1}: {2} {3}".format(args.file, line, code, message), file=sys.stderr)
        return 1

    result = parse(text)
    if not result.ok or result.packet is None:
        for issue in result.errors:
            code, message, line = split_issue(issue)
            print("{0}:{1}: {2} {3}".format(args.file, line, code, message), file=sys.stderr)
        return 1
    sys.stdout.write(serialize(result.packet))
    return 0


def _cmd_m2h(args: argparse.Namespace) -> int:
    """Render a packet as human-readable Russian text (m>h untranspile)."""

    if args.file == "-":
        text = _strip_file_terminator(sys.stdin.read())
    else:
        try:
            text = _read_text(args.file)
        except OSError as exc:
            issue = format_issue("E_IO", "cannot read file: {0}".format(exc), 1)
            code, message, line = split_issue(issue)
            print(
                "{0}:{1}: {2} {3}".format(args.file, line, code, message),
                file=sys.stderr,
            )
            return 1

    result = parse(text)
    if not result.ok or result.packet is None:
        for issue in result.errors:
            code, message, line = split_issue(issue)
            print(
                "{0}:{1}: {2} {3}".format(args.file, line, code, message),
                file=sys.stderr,
            )
        return 1
    output = humanize(result.packet)
    if output and not output.endswith("\n"):
        output += "\n"
    sys.stdout.write(output)
    return 0


def _cmd_transpile(args: argparse.Namespace) -> int:
    if args.file == "-":
        text = sys.stdin.read()
    else:
        try:
            text = _read_text(args.file)
        except OSError as exc:
            print(
                "microwire transpile: cannot read file: {0}".format(exc),
                file=sys.stderr,
            )
            return 2

    try:
        result = transpile(
            text,
            sender=args.from_,
            receiver=args.to,
            task_id=args.task_id,
            op=args.op,
            priority=args.prio,
            mode=args.mode,
            model=args.model,
            host=args.host,
            timeout=args.timeout,
            use_model=not args.no_model,
            include_quote=args.with_quote,
        )
    except (ValueError, RuntimeError) as exc:
        print("microwire transpile: {0}".format(exc), file=sys.stderr)
        return 2

    output = result.text
    if not output.endswith("\n"):
        output += "\n"
    sys.stdout.write(output)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m microwire",
        description="Microwire protocol engine",
    )
    subparsers = parser.add_subparsers(dest="command")

    check = subparsers.add_parser("check", help="validate Microwire packets")
    check.add_argument("files", nargs="+", help="packet files to validate")
    check.add_argument("--root", default=None, help="workspace root for @file: refs")
    check.add_argument("--max-bytes", type=int, default=None, help="channel size limit")
    check.add_argument("--json", action="store_true", help="emit JSON diagnostics")
    check.add_argument(
        "--allow-env",
        action="append",
        default=[],
        metavar="VAR",
        help="allowlist an environment variable for @env: refs (repeatable)",
    )
    check.set_defaults(func=_cmd_check)

    thread_cmd = subparsers.add_parser(
        "thread", help="validate a thread across terminal states"
    )
    thread_cmd.add_argument("files", nargs="+", help="packet files in thread order")
    thread_cmd.add_argument("--root", default=None, help="workspace root for @file: refs")
    thread_cmd.set_defaults(func=_cmd_thread)

    fmt = subparsers.add_parser("fmt", help="normalize a packet via the serializer")
    fmt.add_argument("file", help="packet file to normalize")
    fmt.set_defaults(func=_cmd_fmt)

    m2h = subparsers.add_parser(
        "m2h",
        aliases=["untranspile"],
        help="render a packet as human-readable text (m>h untranspile)",
    )
    m2h.add_argument("file", help="packet file to render, or - to read stdin")
    m2h.set_defaults(func=_cmd_m2h)

    transpile_cmd = subparsers.add_parser(
        "transpile", help="transpile human text into a h>m Microwire packet"
    )
    transpile_cmd.add_argument("--from", dest="from_", required=True, help="sender id")
    transpile_cmd.add_argument("--to", required=True, help="receiver id")
    transpile_cmd.add_argument("--id", dest="task_id", required=True, help="task id")
    transpile_cmd.add_argument("--op", default="TASK", help="operator (default: TASK)")
    transpile_cmd.add_argument(
        "--prio", type=int, default=2, help="priority 1..3 (default: 2)"
    )
    transpile_cmd.add_argument("--mode", default="std", help="mode min|std|safe (default: std)")
    transpile_cmd.add_argument(
        "--model", default="qwen2.5:0.5b", help="ollama model (default: qwen2.5:0.5b)"
    )
    transpile_cmd.add_argument(
        "--host",
        default="http://127.0.0.1:11434",
        help="ollama host (default: http://127.0.0.1:11434)",
    )
    transpile_cmd.add_argument(
        "--timeout", type=float, default=10.0, help="model timeout in seconds (default: 10)"
    )
    transpile_cmd.add_argument(
        "--no-model",
        action="store_true",
        help="code-only transpiling (fallback meaning, no network)",
    )
    transpile_cmd.add_argument(
        "--with-quote",
        action="store_true",
        help="include the masked quote: debug field (omitted by default)",
    )
    transpile_cmd.add_argument(
        "file", help="text file to transpile, or - to read stdin"
    )
    transpile_cmd.set_defaults(func=_cmd_transpile)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    func = getattr(args, "func", None)
    if func is None:
        parser.print_help()
        return 2
    return int(func(args))


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
