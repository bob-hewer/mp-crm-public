"""Persistence port for synchronous idempotent command responses."""

from typing import Protocol
from uuid import UUID


class ICommandReplayRepository(Protocol):
    async def lock(self, actor_id: UUID, operation: str, key: str) -> None: ...
    async def get(
        self, actor_id: UUID, operation: str, key: str
    ) -> tuple[str, dict[str, object]] | None: ...
    async def save(
        self,
        actor_id: UUID,
        operation: str,
        key: str,
        request_hash: str,
        response: dict[str, object],
    ) -> None: ...
    async def purge_expired(self, limit: int = 1000) -> int: ...
