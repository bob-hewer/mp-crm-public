"""Durable, multi-process login admission control, not an in-memory counter."""

from datetime import datetime
from typing import Protocol


class ILoginThrottle(Protocol):
    async def reserve(self, account: bytes, address: bytes, now: datetime) -> int:
        """Atomically consume admission in both buckets; return 0 or Retry-After."""
        ...

    async def clear_account(self, account: bytes) -> None:
        """A successful login does not reset the shared address bucket."""
        ...
