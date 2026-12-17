"""Reference resolver for Microwire (``@file:``, ``@art:``, ``@mem:``, ``@env:``).

References are recognised only in the values of the ``in`` and ``ref`` fields
(see SPEC.md §5). Resolution is done by the harness/runtime, never by the model.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Iterable, Mapping, Optional, Set, Tuple, Union

DEFAULT_MAX_TOKENS = 200
CHARS_PER_TOKEN = 4

_REF_RE = re.compile(r"^@(file|art|mem|env):(.*)$", re.DOTALL)
_FILE_TARGET_RE = re.compile(r"^(.+?)(?:#L(\d+)(?:-(\d+))?)?$", re.DOTALL)


class RefError(Exception):
    """Raised when a reference cannot be resolved.

    ``code`` is a short machine-readable reason: ``traversal``, ``env_denied``,
    ``not_found``, ``no_root``, ``no_store``, ``bad_ref``, ``bad_range``.
    """

    def __init__(self, code: str, message: Optional[str] = None) -> None:
        self.code = code
        self.message = message if message is not None else code
        super().__init__(self.message)


@dataclass
class ResolvedRef:
    """Result of resolving a single reference."""

    ref: str
    kind: str
    target: str
    content: Optional[str] = None
    summary: str = ""
    truncated: bool = False
    line_start: Optional[int] = None
    line_end: Optional[int] = None
    ok: bool = True


class ArtifactStore:
    """Interface for an artifact store used by ``@art:<id>``."""

    def get(self, artifact_id: str) -> Optional[str]:
        raise NotImplementedError


class InMemoryStore(ArtifactStore):
    """In-memory artifact store (tests, local harness)."""

    def __init__(self, items: Optional[Dict[str, str]] = None) -> None:
        self.items: Dict[str, str] = dict(items or {})

    def get(self, artifact_id: str) -> Optional[str]:
        return self.items.get(artifact_id)

    def put(self, artifact_id: str, value: str) -> None:
        self.items[artifact_id] = value


class MemoryStore:
    """Interface for the agent memory store used by ``@mem:<key>``."""

    def get(self, key: str) -> Optional[str]:
        raise NotImplementedError


class InMemoryMemoryStore(MemoryStore):
    """In-memory memory store stub."""

    def __init__(self, items: Optional[Dict[str, str]] = None) -> None:
        self.items: Dict[str, str] = dict(items or {})

    def get(self, key: str) -> Optional[str]:
        return self.items.get(key)

    def put(self, key: str, value: str) -> None:
        self.items[key] = value


class Refs:
    """Resolve Microwire references against a confined workspace root.

    :param root: workspace root for ``@file:`` resolution; ``None`` disables
        file references.
    :param allow_env: iterable of environment variable names that may be read.
        ``@env:`` outside this allowlist is refused without touching ``environ``.
    :param artifacts: :class:`ArtifactStore` for ``@art:``.
    :param memory: :class:`MemoryStore` for ``@mem:``.
    :param max_tokens: size threshold; content above ``max_tokens * 4`` chars
        is replaced by a short summary/reference instead of the full text.
    :param environ: environment mapping (defaults to ``os.environ``).
    """

    def __init__(
        self,
        root: Optional[Union[str, "os.PathLike[str]", Path]] = None,
        allow_env: Iterable[str] = (),
        artifacts: Optional[ArtifactStore] = None,
        memory: Optional[MemoryStore] = None,
        max_tokens: int = DEFAULT_MAX_TOKENS,
        environ: Optional[Mapping[str, str]] = None,
    ) -> None:
        self.root: Optional[str] = (
            os.path.realpath(str(root)) if root is not None else None
        )
        self.allow_env: Set[str] = set(allow_env or ())
        self.artifacts = artifacts
        self.memory = memory
        if max_tokens <= 0:
            raise ValueError("max_tokens must be positive")
        self.max_tokens = int(max_tokens)
        self.max_chars = self.max_tokens * CHARS_PER_TOKEN
        self._environ = environ

    # -- public API ---------------------------------------------------------

    def resolve(self, value: str) -> ResolvedRef:
        """Resolve a single reference string.

        Raises :class:`RefError` on refusal or failure.
        """

        if not isinstance(value, str):
            raise RefError("bad_ref", "reference must be a string")
        raw = value.strip()
        match = _REF_RE.match(raw)
        if not match:
            raise RefError("bad_ref", "not a reference: {0!r}".format(value))
        kind = match.group(1)
        rest = match.group(2).strip()

        if kind == "file":
            return self._resolve_file(raw, rest)
        target = rest.split()[0] if rest.split() else ""
        if not target:
            raise RefError("bad_ref", "empty reference target")
        if kind == "art":
            return self._resolve_artifact(raw, target)
        if kind == "mem":
            return self._resolve_memory(raw, target)
        return self._resolve_env(raw, target)

    # -- individual kinds ---------------------------------------------------

    def _resolve_file(self, raw: str, target: str) -> ResolvedRef:
        target = target.strip()
        if not target:
            raise RefError("bad_ref", "empty file reference")
        fmatch = _FILE_TARGET_RE.match(target)
        if not fmatch:
            raise RefError("bad_ref", "malformed file reference")
        path_part = fmatch.group(1)
        start_s = fmatch.group(2)
        end_s = fmatch.group(3)
        line_start: Optional[int] = None
        line_end: Optional[int] = None
        if start_s is not None:
            line_start = int(start_s)
            line_end = int(end_s) if end_s is not None else line_start
            if line_start < 1 or line_end < line_start:
                raise RefError("bad_range", "invalid line range")

        if self.root is None:
            raise RefError("no_root", "@file: requires a workspace root")
        if not path_part or os.path.isabs(path_part):
            # Absolute paths are allowed only if they resolve inside root; the
            # containment check below decides.
            pass
        candidate = os.path.realpath(os.path.join(self.root, path_part))
        if not self._inside_root(candidate):
            raise RefError(
                "traversal", "path escapes workspace root: {0}".format(path_part)
            )
        if not os.path.isfile(candidate):
            raise RefError("not_found", "file not found: {0}".format(path_part))
        try:
            with open(candidate, "r", encoding="utf-8", errors="replace") as fh:
                content = fh.read()
        except OSError as exc:
            raise RefError("not_found", "cannot read file: {0}".format(exc))

        if line_start is not None and line_end is not None:
            lines = content.splitlines()
            if line_start > len(lines):
                raise RefError("bad_range", "line range out of bounds")
            end = min(line_end, len(lines))
            content = "\n".join(lines[line_start - 1 : end])

        return self._fit(
            raw,
            kind="file",
            target=target,
            content=content,
            line_start=line_start,
            line_end=line_end,
        )

    def _inside_root(self, candidate: str) -> bool:
        assert self.root is not None
        try:
            return os.path.commonpath([self.root, candidate]) == self.root
        except ValueError:
            return False

    def _resolve_artifact(self, raw: str, target: str) -> ResolvedRef:
        if self.artifacts is None:
            raise RefError("no_store", "no artifact store configured")
        content = self.artifacts.get(target)
        if content is None:
            raise RefError("not_found", "artifact not found: {0}".format(target))
        return self._fit(raw, kind="art", target=target, content=str(content))

    def _resolve_memory(self, raw: str, target: str) -> ResolvedRef:
        if self.memory is None:
            raise RefError("no_store", "no memory store configured")
        content = self.memory.get(target)
        if content is None:
            raise RefError("not_found", "memory key not found: {0}".format(target))
        return self._fit(raw, kind="mem", target=target, content=str(content))

    def _resolve_env(self, raw: str, target: str) -> ResolvedRef:
        # Security: check the allowlist BEFORE touching the environment.
        if target not in self.allow_env:
            raise RefError(
                "env_denied", "environment variable not allowlisted: {0}".format(target)
            )
        env = self._environ if self._environ is not None else os.environ
        if target not in env:
            raise RefError("not_found", "environment variable not set: {0}".format(target))
        content = str(env[target])
        return self._fit(raw, kind="env", target=target, content=content)

    # -- size threshold -----------------------------------------------------

    def _fit(
        self,
        raw: str,
        kind: str,
        target: str,
        content: str,
        line_start: Optional[int] = None,
        line_end: Optional[int] = None,
    ) -> ResolvedRef:
        if len(content) > self.max_chars:
            est_tokens = (len(content) + CHARS_PER_TOKEN - 1) // CHARS_PER_TOKEN
            summary = (
                "@{kind}:{target} is {chars} chars (~{tokens} tok), over the "
                "{limit} char limit; reference it instead of inlining"
            ).format(
                kind=kind,
                target=target,
                chars=len(content),
                tokens=est_tokens,
                limit=self.max_chars,
            )
            return ResolvedRef(
                ref=raw,
                kind=kind,
                target=target,
                content=None,
                summary=summary,
                truncated=True,
                line_start=line_start,
                line_end=line_end,
                ok=True,
            )
        return ResolvedRef(
            ref=raw,
            kind=kind,
            target=target,
            content=content,
            summary="@{0}:{1}".format(kind, target),
            truncated=False,
            line_start=line_start,
            line_end=line_end,
            ok=True,
        )


# Pattern used by the parser to find references inside `in:`/`ref:` values.
REF_IN_TEXT_RE = re.compile(r"@(file|art|mem|env):[^\s]+")


def iter_refs(value: str) -> Tuple[str, ...]:
    """Extract reference tokens from a field value (``in``/``ref`` only)."""

    out = []
    for match in REF_IN_TEXT_RE.finditer(value or ""):
        token = match.group(0).rstrip(",;.)]")
        if token:
            out.append(token)
    return tuple(out)
