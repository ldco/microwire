"""Command-line interface for the Microwire engine (TZ §3.6).

Commands::

    python3 -m microwire check <file>... [--root DIR] [--max-bytes N] [--json]
    python3 -m microwire fmt <file>
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .parser import parse
from .refs import Refs
from .serializer import serialize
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


def _read_text(path: str) -> str:
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        return fh.read()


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


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m microwire",
        description="Microwire (A2A-Slim) protocol engine",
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

    fmt = subparsers.add_parser("fmt", help="normalize a packet via the serializer")
    fmt.add_argument("file", help="packet file to normalize")
    fmt.set_defaults(func=_cmd_fmt)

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
