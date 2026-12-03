"""Database availability contract without persistence dependencies."""

from typing import Protocol


class IDatabaseProbe(Protocol):
    """Report whether the configured database can answer a minimal query."""

    async def is_available(self) -> bool:
        """Return false for a timeout or database connectivity failure."""
        ...
