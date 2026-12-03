"""Stable versioned keys for tests that retry the same synchronous command."""

from datetime import UTC, datetime
from uuid import NAMESPACE_URL, uuid5

_ISSUED = int(datetime.now(UTC).timestamp())


def replay_key(label: str, *, issued_at: datetime | None = None) -> str:
    issued = _ISSUED if issued_at is None else int(issued_at.timestamp())
    return f"v1.{issued}.{uuid5(NAMESPACE_URL, label).hex}"
