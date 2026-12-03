"""Replaceable password hashing port; cryptography stays outside application code."""

from typing import Protocol


class IPasswordHasher(Protocol):
    async def hash(self, password: str) -> str:
        """Return a salted encoded hash without blocking the event loop."""
        ...

    async def verify(self, password: str, encoded_hash: str) -> bool:
        """Return False for a mismatch or malformed stored hash."""
        ...

    async def dummy_verify(self, password: str) -> None:
        """Perform comparable work when no account exists, without import-time I/O."""
        ...
