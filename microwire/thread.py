"""Thread ledger: terminal states close a task branch (SPEC.md §11).

``OK`` / ``ERR`` / ``ABORT`` close the task id they carry. A closed id also
closes its hierarchical children (``#t14`` closes ``#t14.1``, ``#t14.1.2``).
"""

from __future__ import annotations

from typing import List, Set

from .types import E_CLOSED, TERMINAL_OPS, WirePacket, format_issue


def _normalize_id(task_id: str) -> str:
    return (task_id or "").lstrip("#").strip()


class ThreadLedger:
    """Tracks task ids closed by terminal packets in one conversation thread."""

    def __init__(self) -> None:
        self._closed: Set[str] = set()

    @property
    def closed(self) -> Set[str]:
        """Copy of the closed task ids observed so far."""

        return set(self._closed)

    def observe(self, packet: WirePacket) -> None:
        """Record a terminal packet's task id as closed."""

        header = packet.header
        task_id = _normalize_id(header.task_id)
        if header.op in TERMINAL_OPS and task_id:
            self._closed.add(task_id)

    def is_closed(self, task_id: str) -> bool:
        """True when ``task_id`` is closed, directly or via a closed ancestor."""

        normalized = _normalize_id(task_id)
        if not normalized:
            return False
        for closed in self._closed:
            if normalized == closed or normalized.startswith(closed + "."):
                return True
        return False

    def errors_for(self, packet: WirePacket) -> List[str]:
        """Return ``[E_CLOSED ...]`` when the packet targets a closed branch."""

        task_id = _normalize_id(packet.header.task_id)
        if self.is_closed(task_id):
            return [
                format_issue(
                    E_CLOSED, "task #{0} is closed".format(task_id)
                )
            ]
        return []
